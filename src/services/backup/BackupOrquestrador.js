'use strict';

/**
 * Orquestrador do backup.
 *
 * Ciclo de uma execução:
 *  1. fecha a porta das operações críticas (espera as ativas, até drenagemMs);
 *  2. com a porta fechada: fotografa o banco (síncrono) e inventaria o
 *     storage (só stat); reabre a porta — o atendimento fica parado apenas
 *     esse instante;
 *  3. monta o plano de integridade a partir da fotografia; estado
 *     transitório → aborta e repete;
 *  4. lê os hashes.json dos Dossiês e incorpora os sha256 esperados;
 *  5. para cada arquivo novo/alterado (ou todos, na verificação diária):
 *     lê, confere com o stat da captura (arquivo instável → repete), confere
 *     o sha256 esperado, cifra e envia uma única vez (conteúdo endereçado);
 *  6b. com Object Lock: estende (nunca reduz) e relê a trava de cada documento
 *     citado até a data exigida por cada série; série sem proteção
 *     confirmada não grava manifesto (alerta e nova tentativa) — BACKUP.md D7;
 *  6. cifra e envia a fotografia do banco e o manifesto de cada série
 *     (horário sempre; diário/semanal/mensal na primeira execução do período);
 *  7. confere cada envio relendo o objeto; só então grava o estado local.
 *
 * Um backup só é "concluído" se o manifesto foi enviado e conferido. Objetos
 * enviados por uma execução interrompida são reaproveitados pela seguinte.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { promisify } = require('util');
const { capturarReferencias, documentosDaCaptura, serializarCaptura, inventariarArquivos } = require('./BackupCaptura');
const gzipAssincrono = promisify(zlib.gzip);
const { criarPlano, incorporarHashesDossie, conferirConteudo } = require('./BackupIntegridade');
const { cifrar, nomeObjetoArquivo, sha256, autenticarManifesto } = require('./BackupCripto');

const VERSAO_MANIFESTO = 1;
// Falhas que normalmente se resolvem sozinhas em minutos: só viram alerta
// depois de várias seguidas.
const FALHAS_TRANSITORIAS = new Set(['drenagem_expirada', 'estado_transitorio', 'arquivo_instavel', 'arquivo_desapareceu']);
const ALERTAR_APOS_TRANSITORIAS = 3;

class ErroBackup extends Error {
  constructor(codigo, detalhe) { super(codigo); this.codigo = codigo; this.detalhe = detalhe; this.name = 'ErroBackup'; }
}

function marcadoresDeSerie(data, fusoHorario) {
  const partes = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: fusoHorario, year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(data).map(p => [p.type, p.value]));
  const dia = `${partes.year}-${partes.month}-${partes.day}`;
  // Semana ISO-8601 calculada sobre a data local.
  const d = new Date(Date.UTC(+partes.year, +partes.month - 1, +partes.day));
  const diaSemana = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - diaSemana);
  const anoIso = d.getUTCFullYear();
  const semana = Math.ceil(((d - Date.UTC(anoIso, 0, 1)) / 86400000 + 1) / 7);
  return { dia, semana: `${anoIso}-W${String(semana).padStart(2, '0')}`, mes: `${partes.year}-${partes.month}` };
}

function criarOrquestrador(opcoes) {
  const {
    db, storageBase, operacoes, destino, chavePublica, chaveIndice, arquivoEstado,
    confianca = () => ({ chavesDossie: [], tsaRaizesPem: null }),
    notificar = async () => {},
    relogio = () => new Date(),
    drenagemMs = 15000,
    janelaTransitoriaMs = 10 * 60 * 1000,
    intervaloMs = 60 * 60 * 1000,
    atrasoInicialMs = 2 * 60 * 1000,
    esperasRetentativaMs = [5 * 60 * 1000, 15 * 60 * 1000, 45 * 60 * 1000],
    fusoHorario = 'America/Sao_Paulo',
    versaoApp = null,
    ganchos = {}            // só para testes (ex.: aposInventario)
  } = opcoes;
  if (!db || !storageBase || !operacoes || !destino || !chavePublica || !chaveIndice || !arquivoEstado) {
    throw new Error('orquestrador_configuracao_incompleta');
  }

  let execucaoAtual = null;
  let sinal = null;
  let temporizador = null;
  let parado = false;
  let falhasSeguidas = 0;
  let ultimoResultado = null;

  // ── estado local (fora do storage inventariado) ──
  function lerEstado() {
    try { return JSON.parse(fs.readFileSync(arquivoEstado, 'utf8')); }
    catch (e) {
      if (e.code === 'ENOENT') return { arquivos: null, series: {} };
      // Estado corrompido: recomeça com verificação completa (nada se perde,
      // objetos já enviados são reaproveitados pelo nome).
      return { arquivos: null, series: {}, estadoAnteriorIlegivel: true };
    }
  }
  function gravarEstado(estado) {
    try {
      fs.mkdirSync(path.dirname(arquivoEstado), { recursive: true });
      const tmp = `${arquivoEstado}.${crypto.randomBytes(6).toString('hex')}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(estado));
      fs.renameSync(tmp, arquivoEstado);
    } catch {
      throw new ErroBackup('estado_nao_gravado');
    }
  }

  function verificarAborto() { if (sinal && sinal.abortado) throw new ErroBackup('interrompido'); }

  async function lerEstavel(caminho, info) {
    const abs = path.join(storageBase, ...caminho.split('/'));
    let buf, st;
    try {
      buf = await fs.promises.readFile(abs);
      st = await fs.promises.stat(abs);
    } catch (e) {
      if (e.code === 'ENOENT') throw new ErroBackup('arquivo_desapareceu', caminho);
      throw new ErroBackup('leitura_falhou', caminho);
    }
    if (buf.length !== info.tamanho || st.size !== info.tamanho || st.mtimeMs !== info.mtimeMs) {
      throw new ErroBackup('arquivo_instavel', caminho);
    }
    return buf;
  }

  // Erros do destino viram códigos estáveis (destino_conexao_falhou,
  // destino_credenciais_invalidas…), sem mensagem do provedor.
  const erroDoDestino = (e, padrao) => (e && e.name === 'ErroDestino' && e.codigo)
    ? new ErroBackup(`destino_${e.codigo}`) : new ErroBackup(padrao);

  async function existeNoDestino(chave) {
    try { return await destino.existe(chave); } catch (e) { throw erroDoDestino(e, 'destino_indisponivel'); }
  }

  async function enviarConferido(chave, conteudoPlano, { comprimir = false, jaComprimido = false, retencaoAte = null } = {}) {
    verificarAborto();
    const objeto = cifrar(conteudoPlano, chavePublica, chave, { comprimir, jaComprimido });
    let jaExistia = false;
    try {
      await destino.colocar(chave, objeto, retencaoAte ? { retencaoAte } : undefined);
    } catch (e) {
      if (!(e && e.codigo === 'objeto_ja_existe')) throw erroDoDestino(e, 'envio_falhou');
      // Arquivo: conteúdo endereçado — o objeto existente tem o mesmo conteúdo.
      if (chave.startsWith('arquivos/')) return false;
      // Banco/manifesto (nome único por execução): só pode existir se uma
      // tentativa anterior DESTA mesma escrita chegou ao destino (ex.: timeout
      // na resposta). Conferido abaixo byte a byte; qualquer outro conteúdo é erro.
      jaExistia = true;
    }
    let devolvido;
    try { devolvido = await destino.obter(chave); }
    catch (e) { throw erroDoDestino(e, 'verificacao_pos_envio_falhou'); }
    if (sha256(devolvido) !== sha256(objeto)) {
      throw new ErroBackup(jaExistia ? 'objeto_conflitante_no_destino' : 'verificacao_pos_envio_falhou');
    }
    return true;
  }

  /** Banco serializado em fatias direto num gzip assíncrono (zlib roda no threadpool). */
  async function serializarBancoComprimido(captura) {
    const gz = zlib.createGzip({ level: 6 });
    const partes = [];
    gz.on('data', (c) => partes.push(c));
    const terminou = new Promise((ok, falha) => { gz.once('end', ok); gz.once('error', falha); });
    const escrever = (buf) => new Promise((ok) => { if (gz.write(buf)) ok(); else gz.once('drain', ok); });
    try {
      const meta = await serializarCaptura(captura, escrever, { verificarAborto });
      gz.end();
      await terminou;
      return { ...meta, comprimido: Buffer.concat(partes) };
    } catch (e) {
      gz.destroy();
      throw e;
    }
  }

  /** Executa fn sobre os itens com no máximo `limite` em paralelo; para no primeiro erro. */
  async function emParalelo(itens, limite, fn) {
    let i = 0, erro = null;
    const trabalhador = async () => {
      while (!erro && i < itens.length) {
        const item = itens[i++];
        try { await fn(item); } catch (e) { erro = erro || e; }
      }
    };
    await Promise.all(Array.from({ length: Math.min(limite, itens.length) }, trabalhador));
    if (erro) throw erro;
  }

  async function notificarSemFalhar(evento) {
    try { await notificar(evento); } catch { /* alerta indisponível não muda o resultado do backup */ }
  }

  async function executarUmaVez() {
    const inicio = relogio();
    const id = crypto.randomBytes(6).toString('hex');

    // 0. destino acessível? (antes de fechar a porta: com o destino fora do
    // ar, ninguém espera à toa)
    if (typeof destino.verificarAcesso === 'function') {
      try { await destino.verificarAcesso(); } catch (e) { throw erroDoDestino(e, 'destino_indisponivel'); }
    }

    // 1. captura com a porta fechada: SÓ as referências (milissegundos).
    const porta = await operacoes.fecharParaCaptura(drenagemMs);
    let captura;
    try {
      if (!porta.ok) throw new ErroBackup('drenagem_expirada', String(porta.ativas));
      captura = capturarReferencias(db);
    } finally {
      porta.reabrir();
    }

    // 2. com a porta aberta: serializa o banco em fatias direto para um gzip
    // assíncrono (fora do event loop) e lista o storage.
    const banco = await serializarBancoComprimido(captura);
    const inventario = await inventariarArquivos(storageBase);
    if (ganchos.aposInventario) await ganchos.aposInventario();

    // 3. plano de integridade
    const plano = criarPlano({
      autorizacoes: documentosDaCaptura(captura, 'autorizacoes'),
      imobiliarias: documentosDaCaptura(captura, 'imobiliarias'),
      agora: inicio.getTime(), janelaTransitoriaMs
    });
    if (plano.transitorios.length) throw new ErroBackup('estado_transitorio', String(plano.transitorios.length));

    const estado = lerEstado();
    const marcas = marcadoresDeSerie(inicio, fusoHorario);
    const series = ['horario'];
    if (estado.series.diario !== marcas.dia) series.push('diario');
    if (estado.series.semanal !== marcas.semana) series.push('semanal');
    if (estado.series.mensal !== marcas.mes) series.push('mensal');
    const verificacaoCompleta = series.includes('diario') || !estado.arquivos;

    // Proteção exigida por série (Object Lock): o manifesto da série S só vale
    // se cada documento citado estiver travado até início + dias(S) + folga.
    // Sem Object Lock no destino (disco local, desenvolvimento): não se aplica.
    const ret = destino.retencao || null;
    const retencoesAnteriores = (estado.retencoes && typeof estado.retencoes === 'object') ? estado.retencoes : {};
    const DIA_MS = 86400000;
    const exigida = {};
    let exigidaMaxima = 0, alvoDocumentos = null;
    if (ret) {
      for (const s of series) {
        exigida[s] = inicio.getTime() + ((ret.dias[s] || 0) + (ret.folgaDias || 0)) * DIA_MS;
        exigidaMaxima = Math.max(exigidaMaxima, exigida[s]);
      }
      // Ao estender, vai pelo menos ao prazo de "arquivos" (agrupa: a série
      // horária não reabre a trava de cada documento a toda hora).
      alvoDocumentos = Math.max(exigidaMaxima, inicio.getTime() + ((ret.dias.arquivos || 0) + (ret.folgaDias || 0)) * DIA_MS);
    }

    // 4. Dossiês
    const leituras = new Map();
    const chavesObservadas = new Map();
    for (const d of plano.dossies) {
      verificarAborto();
      const caminho = `${d.dir}/hashes.json`;
      const info = inventario.arquivos.get(caminho);
      if (!info) continue; // ausência vira divergência adiante
      const buf = await lerEstavel(caminho, info);
      leituras.set(caminho, buf);
      const pub = incorporarHashesDossie(plano, d, buf);
      if (pub) chavesObservadas.set(pub.keyId, pub.chavePublicaPem);
    }

    // 5. arquivos
    const arquivosEstado = {};
    const arquivosManifesto = [];
    let enviados = 0, lidos = 0, adiados = 0;
    const enviadosAgora = new Set();   // documentos gravados nesta execução (trava a confirmar)
    const caminhos = [...inventario.arquivos.keys()].sort();
    for (const caminho of caminhos) {
      verificarAborto();
      const info = inventario.arquivos.get(caminho);
      const esp = plano.esperados.get(caminho);
      // Sem referência no banco capturado e criado/alterado DEPOIS da captura:
      // pertence a um estado posterior (pode até estar sendo gravado por uma
      // operação nova). Fica para o próximo backup.
      if (!esp && info.mtimeMs > captura.capturadoEmMs) { adiados++; continue; }
      const anterior = estado.arquivos && estado.arquivos[caminho];
      const inalterado = anterior && anterior.tamanho === info.tamanho && anterior.mtimeMs === info.mtimeMs
        && (!esp || !esp.sha256 || esp.sha256 === anterior.sha256);
      let sha, objeto, verificacao, divergente = false;
      if (inalterado && !verificacaoCompleta) {
        ({ sha256: sha, objeto, verificacao } = anterior);
      } else {
        const buf = leituras.get(caminho) || await lerEstavel(caminho, info);
        lidos++;
        sha = sha256(buf);
        const r = conferirConteudo(plano, caminho, buf, sha);
        verificacao = r.verificacao;
        if (r.divergencia) { plano.divergencias.push(r.divergencia); divergente = true; }
        objeto = nomeObjetoArquivo(chaveIndice, sha);
        if (!(await existeNoDestino(objeto))) {
          // Reenvio de um documento que sumiu do destino volta com a trava que
          // ele já tinha (manifestos antigos dependem dela), nunca menos.
          const retencaoAte = alvoDocumentos && new Date(Math.max(alvoDocumentos, Number(retencoesAnteriores[objeto]) || 0));
          if (await enviarConferido(objeto, buf, { retencaoAte })) { enviados++; enviadosAgora.add(objeto); }
        }
      }
      // Arquivo divergente não entra no estado: será relido na próxima vez.
      if (!divergente) arquivosEstado[caminho] = { tamanho: info.tamanho, mtimeMs: info.mtimeMs, sha256: sha, objeto, verificacao };
      arquivosManifesto.push({
        caminho, tamanho: info.tamanho, mtimeMs: info.mtimeMs, sha256: sha, objeto, verificacao,
        tipo: esp ? esp.tipo : null, autorizacao: esp ? esp.codigo : null, divergente
      });
    }

    // 6. referenciados ausentes
    for (const [caminho, esp] of plano.esperados) {
      if (!inventario.arquivos.has(caminho)) {
        plano.divergencias.push({ codigo: 'arquivo_referenciado_ausente', caminho, autorizacao: esp.codigo, tipo: esp.tipo });
      }
    }

    // Pacote de confiança: chaves públicas e raízes TSA (só material público).
    const conf = confianca() || {};
    const confiaveis = new Map((conf.chavesDossie || []).map(c => [c.keyId, c]));
    const observadas = [...chavesObservadas].map(([keyId, pem]) => ({ keyId, chavePublicaPem: pem, confiavel: confiaveis.has(keyId) }));
    for (const o of observadas) {
      if (!o.confiavel) plano.pendencias.push({ codigo: 'chave_dossie_nao_confiavel', keyId: o.keyId });
    }

    const situacao = plano.divergencias.length ? 'divergente' : (plano.pendencias.length ? 'com_pendencias' : 'integro');

    // 6b. proteção dos documentos citados. Estende (nunca reduz) a trava de
    // cada documento cuja proteção conhecida não cobre a série mais exigente
    // desta execução; com verificação, a data vem RELIDA do destino.
    const retencoes = {};            // objeto → trava confirmada (ms), só dos citados agora
    const seriesProtegidas = [];
    const seriesNaoProtegidas = [];  // { serie, objetos, codigos }
    let retencoesEstendidas = 0;
    if (ret) {
      const objetosCitados = [...new Set(arquivosManifesto.map(a => a.objeto))];
      const falhasRetencao = new Map();
      const pendentes = [];
      for (const o of objetosCitados) {
        const conhecida = Number(retencoesAnteriores[o]) || 0;
        // Recém-gravado: a trava pedida no envio também é relida e confirmada.
        if (conhecida >= exigidaMaxima && !enviadosAgora.has(o)) retencoes[o] = conhecida; else pendentes.push(o);
      }
      await emParalelo(pendentes, 8, async (o) => {
        verificarAborto();
        try {
          const r = await destino.garantirRetencao(o, new Date(alvoDocumentos));
          retencoes[o] = r.ate.getTime();
          if (r.alterado) retencoesEstendidas++;
        } catch (e) {
          if (e instanceof ErroBackup) throw e;
          const codigo = (e && e.codigo) || 'retencao_falhou';
          falhasRetencao.set(o, codigo);
          // Trava já confirmada antes continua valendo (ex.: rede caiu agora),
          // exceto se o objeto sumiu do destino: aí não protege nada.
          if (retencoesAnteriores[o] && codigo !== 'objeto_inexistente') retencoes[o] = Number(retencoesAnteriores[o]);
        }
      });
      for (const s of series) {
        const faltando = objetosCitados.filter(o => !(retencoes[o] >= exigida[s]));
        if (!faltando.length) { seriesProtegidas.push(s); continue; }
        seriesNaoProtegidas.push({ serie: s, objetos: faltando.length, codigos: [...new Set(faltando.map(o => falhasRetencao.get(o) || 'retencao_insuficiente'))] });
      }
      // Documento ausente (ou oculto) no destino: sai do estado local para ser
      // relido e reenviado na próxima execução.
      // A trava que ele tinha fica registrada (sem valer como proteção agora):
      // o reenvio volta com ela e é relido antes de proteger qualquer série.
      const retencoesParaEstado = { ...retencoes };
      for (const [o, codigo] of falhasRetencao) {
        if (codigo !== 'objeto_inexistente') continue;
        if (retencoesAnteriores[o]) retencoesParaEstado[o] = Number(retencoesAnteriores[o]);
        for (const [caminho, info] of Object.entries(arquivosEstado)) if (info.objeto === o) delete arquivosEstado[caminho];
      }
      // Nenhuma série protegida: nada é gravado como backup concluído.
      if (!seriesProtegidas.length) {
        // Guarda o que foi aprendido (travas confirmadas, documentos a reenviar)
        // sem marcar série nem sucesso.
        gravarEstado({ ...estado, arquivos: arquivosEstado, retencoes: retencoesParaEstado });
        throw new ErroBackup('retencao_insuficiente', seriesNaoProtegidas.flatMap(x => x.codigos).join(','));
      }
    } else {
      seriesProtegidas.push(...series);
    }

    // 7. banco + manifestos — só das séries cuja proteção foi confirmada.
    const carimbo = inicio.toISOString().replace(/[:.]/g, '-');
    const nomeBase = `${carimbo}_${id}.agbk`;
    const chavesManifesto = [];
    for (const serie of seriesProtegidas) {
      const chaveBanco = `${serie}/banco/${nomeBase}`;
      await enviarConferido(chaveBanco, banco.comprimido, { jaComprimido: true });
      const manifesto = {
        versao: VERSAO_MANIFESTO, id, serie, situacao,
        iniciadoEm: inicio.toISOString(), capturadoEm: captura.capturadoEm, concluidoEm: relogio().toISOString(),
        verificacaoCompleta, versaoApp,
        banco: {
          objeto: chaveBanco, formato: 'agemob-linhas-v1', sha256: banco.sha256, bytes: banco.bytes,
          colecoes: banco.colecoes
        },
        arquivos: arquivosManifesto,
        ignorados: inventario.ignorados,
        pendencias: plano.pendencias,
        divergencias: plano.divergencias,
        // Todos os documentos citados estão travados (Object Lock) até pelo
        // menos `exigidaAte`; `verificada` = data relida do destino.
        protecao: ret ? { modo: ret.modo, exigidaAte: new Date(exigida[serie]).toISOString(), verificada: !!ret.verificavel } : null,
        confianca: {
          chavesDossie: [...confiaveis.values()],
          chavesObservadasNosDossies: observadas,
          tsaRaizesPem: conf.tsaRaizesPem || null
        }
      };
      const chaveManifesto = `${serie}/manifestos/${nomeBase}`;
      // Autenticidade: a cifra com chave pública dá sigilo, mas qualquer um
      // com a chave pública poderia forjar um manifesto. O HMAC com a chave
      // de índice (segredo do servidor, guardado também no cofre) permite à
      // restauração recusar manifestos forjados.
      manifesto.autenticacao = autenticarManifesto(chaveIndice, chaveManifesto, manifesto);
      await enviarConferido(chaveManifesto, await gzipAssincrono(Buffer.from(JSON.stringify(manifesto), 'utf8')), { jaComprimido: true });
      chavesManifesto.push(chaveManifesto);
    }

    // 8. estado local — só depois de tudo enviado e conferido.
    // Série não protegida não é marcada: a próxima execução tenta de novo.
    const novasSeries = { ...estado.series };
    if (situacao !== 'divergente') {
      if (seriesProtegidas.includes('diario')) novasSeries.diario = marcas.dia;
      if (seriesProtegidas.includes('semanal')) novasSeries.semanal = marcas.semana;
      if (seriesProtegidas.includes('mensal')) novasSeries.mensal = marcas.mes;
    }
    gravarEstado({
      versao: 1, ultimaExecucao: id, ultimoSucessoEm: relogio().toISOString(), situacao,
      series: novasSeries, arquivos: arquivosEstado, retencoes
    });

    return {
      situacao, id, series: seriesProtegidas, seriesNaoProtegidas, manifestos: chavesManifesto, verificacaoCompleta,
      estatisticas: {
        colecoes: captura.colecoes.length,
        documentos: captura.colecoes.reduce((s, c) => s + c.docs.length, 0),
        bancoBytes: banco.bytes, bancoComprimidoBytes: banco.comprimido.length,
        arquivos: arquivosManifesto.length, lidos, enviados, adiados, retencoesEstendidas,
        pendencias: plano.pendencias.length, divergencias: plano.divergencias.length
      },
      pendencias: plano.pendencias, divergencias: plano.divergencias
    };
  }

  async function executar() {
    if (execucaoAtual) return { situacao: 'ignorado', codigo: 'ja_em_execucao' };
    sinal = { abortado: false };
    execucaoAtual = (async () => {
      try {
        const r = await executarUmaVez();
        falhasSeguidas = 0;
        ultimoResultado = r;
        if (r.situacao === 'divergente') {
          await notificarSemFalhar({ tipo: 'falha', codigo: 'integridade_divergente', estatisticas: r.estatisticas, divergencias: r.divergencias.map(d => d.codigo) });
        } else if (r.seriesNaoProtegidas.length) {
          // Parte das séries foi gravada, mas alguma não pôde ser protegida:
          // é falha (alerta), mesmo com o backup horário concluído.
          await notificarSemFalhar({ tipo: 'falha', codigo: 'retencao_insuficiente', estatisticas: r.estatisticas,
            divergencias: r.seriesNaoProtegidas.map(x => `${x.serie}:${x.codigos.join('+')}`) });
        } else {
          await notificarSemFalhar({ tipo: 'sucesso', situacao: r.situacao, estatisticas: r.estatisticas, pendencias: r.pendencias.map(p => p.codigo) });
        }
        return r;
      } catch (e) {
        const codigo = e instanceof ErroBackup ? e.codigo : 'erro_interno';
        falhasSeguidas++;
        const r = { situacao: 'falhou', codigo, falhasSeguidas };
        ultimoResultado = r;
        const transitoria = FALHAS_TRANSITORIAS.has(codigo);
        if (codigo !== 'interrompido' && (!transitoria || falhasSeguidas >= ALERTAR_APOS_TRANSITORIAS)) {
          await notificarSemFalhar({ tipo: 'falha', codigo, falhasSeguidas });
        }
        return r;
      } finally {
        execucaoAtual = null;
      }
    })();
    return execucaoAtual;
  }

  function agendar(ms) {
    if (parado) return;
    clearTimeout(temporizador);
    temporizador = setTimeout(async () => {
      const r = await executar();
      if (r.situacao === 'ignorado') return agendar(intervaloMs);
      const espera = r.situacao === 'falhou' && r.codigo !== 'interrompido'
        ? esperasRetentativaMs[Math.min(falhasSeguidas, esperasRetentativaMs.length) - 1]
        : intervaloMs;
      agendar(espera);
    }, ms);
    if (temporizador.unref) temporizador.unref();
  }

  return {
    executar,
    iniciar() { parado = false; agendar(atrasoInicialMs); },
    /** Interrompe a execução em andamento (no próximo ponto seguro) e cancela o agendamento. */
    async parar(timeoutMs = 20000) {
      parado = true;
      clearTimeout(temporizador);
      if (!execucaoAtual) return true;
      sinal.abortado = true;
      return Promise.race([execucaoAtual.then(() => true), new Promise(r => setTimeout(() => r(false), timeoutMs).unref())]);
    },
    estado: () => ({ emExecucao: !!execucaoAtual, falhasSeguidas, ultimoResultado })
  };
}

module.exports = { criarOrquestrador, marcadoresDeSerie, ErroBackup };
