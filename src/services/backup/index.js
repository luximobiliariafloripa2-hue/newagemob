'use strict';

/**
 * Ponto único de integração do backup com o server.js.
 *
 * DESATIVADO por padrão: sem BACKUP_ATIVO=true, o middleware apenas chama
 * next() e nenhum temporizador é criado — o comportamento do servidor fica
 * idêntico ao de antes.
 *
 * Erro de configuração nunca derruba o servidor: o backup fica desligado e
 * o motivo (só o código) vai ao log.
 */

const fs = require('fs');
const path = require('path');
const { criarOperacoesCriticas } = require('./OperacoesCriticas');
const { criarOrquestrador } = require('./BackupOrquestrador');
const { criarDestinoSistemaArquivos } = require('./BackupDestino');
const { criarDestinoS3 } = require('./BackupDestinoS3');
const { carregarChavePublica } = require('./BackupCripto');

class ErroConfigBackup extends Error {
  constructor(codigo) { super(codigo); this.codigo = codigo; }
}

const inteiro = (v, padrao, min) => {
  if (v === undefined || v === '') return padrao;
  const n = Number(v);
  if (!Number.isFinite(n) || n < min) throw new ErroConfigBackup('numero_invalido');
  return n;
};

const DIAS_MAXIMOS_RETENCAO = 3653; // 10 anos

function lerDestinoS3(env, producao) {
  const v = (n) => (env[n] || '').trim();
  const endpoint = v('BACKUP_S3_ENDPOINT');
  if (!endpoint) throw new ErroConfigBackup('BACKUP_S3_ENDPOINT_ausente');
  // Fora de produção aceita http (simulador local de testes); em produção, só https.
  if (!(producao ? /^https:\/\/[^\s/]+/ : /^https?:\/\/[^\s/]+/).test(endpoint)) throw new ErroConfigBackup('BACKUP_S3_ENDPOINT_invalido');
  for (const n of ['BACKUP_S3_REGIAO', 'BACKUP_S3_BUCKET', 'BACKUP_S3_CHAVE_ID', 'BACKUP_S3_SEGREDO']) {
    if (!v(n)) throw new ErroConfigBackup(`${n}_ausente`);
  }
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(v('BACKUP_S3_BUCKET'))) throw new ErroConfigBackup('BACKUP_S3_BUCKET_invalido');
  const lock = v('BACKUP_S3_OBJECT_LOCK').toUpperCase();
  if (lock && !['GOVERNANCE', 'COMPLIANCE', 'DESLIGADO'].includes(lock)) throw new ErroConfigBackup('BACKUP_S3_OBJECT_LOCK_invalido');
  // Em produção o Object Lock é obrigatório (proteção contra exclusão/ransomware).
  if (producao && (!lock || lock === 'DESLIGADO')) throw new ErroConfigBackup('object_lock_obrigatorio_em_producao');
  const retencaoDias = {};
  for (const prefixo of ['horario', 'diario', 'semanal', 'mensal', 'arquivos']) {
    const bruto = v(`BACKUP_S3_LOCK_DIAS_${prefixo.toUpperCase()}`);
    if (bruto) retencaoDias[prefixo] = inteiro(bruto, 0, 1);
    if (retencaoDias[prefixo] > DIAS_MAXIMOS_RETENCAO) throw new ErroConfigBackup('retencao_excessiva');
  }
  // Proteção dos documentos: a trava estendida é RELIDA do destino (chave com
  // readFileRetentions). Em produção com Object Lock, obrigatório.
  const verificarRetencao = v('BACKUP_S3_VERIFICAR_RETENCAO') === 'true';
  if (producao && !verificarRetencao) throw new ErroConfigBackup('verificacao_de_retencao_obrigatoria_em_producao');
  const folgaBruta = v('BACKUP_S3_LOCK_FOLGA_DIAS');
  const folgaDias = folgaBruta ? inteiro(folgaBruta, 2, 0) : 2;
  if (folgaDias > 30) throw new ErroConfigBackup('BACKUP_S3_LOCK_FOLGA_DIAS_invalida');
  return criarDestinoS3({
    endpoint, regiao: v('BACKUP_S3_REGIAO'), bucket: v('BACKUP_S3_BUCKET'),
    chaveId: v('BACKUP_S3_CHAVE_ID'), segredo: v('BACKUP_S3_SEGREDO'),
    verificarRetencao, folgaDias,
    objectLock: lock && lock !== 'DESLIGADO' ? lock : null, retencaoDias,
    escritaCondicional: v('BACKUP_S3_ESCRITA_CONDICIONAL') === 'true',
    checksumSha256: v('BACKUP_S3_CHECKSUM_SHA256') === 'true'
  });
}

function lerConfiguracao(env, { storageBase }) {
  const producao = env.NODE_ENV === 'production';
  const destinoTipo = (env.BACKUP_DESTINO || '').trim();
  let destino;
  if (destinoTipo === 's3') {
    destino = lerDestinoS3(env, producao);
  } else if (destinoTipo === 'sistema_arquivos') {
    // Disco local não é backup externo: recusado em produção.
    if (producao) throw new ErroConfigBackup('destino_local_proibido_em_producao');
    const dirDestino = (env.BACKUP_DESTINO_DIR || '').trim();
    if (!dirDestino) throw new ErroConfigBackup('BACKUP_DESTINO_DIR_ausente');
    if (path.resolve(dirDestino).startsWith(path.resolve(storageBase) + path.sep)) {
      throw new ErroConfigBackup('destino_dentro_do_storage');
    }
    destino = criarDestinoSistemaArquivos(dirDestino);
  } else {
    throw new ErroConfigBackup(destinoTipo ? 'destino_nao_suportado' : 'BACKUP_DESTINO_ausente');
  }

  const pem = (env.BACKUP_CHAVE_PUBLICA || '').replace(/\\n/g, '\n').trim();
  if (!pem) throw new ErroConfigBackup('BACKUP_CHAVE_PUBLICA_ausente');
  let chavePublica;
  try { chavePublica = carregarChavePublica(pem); } catch (e) { throw new ErroConfigBackup(e.codigo || 'BACKUP_CHAVE_PUBLICA_invalida'); }

  const indice = (env.BACKUP_CHAVE_INDICE || '').trim();
  if (!/^[a-f0-9]{64,}$/i.test(indice)) throw new ErroConfigBackup('BACKUP_CHAVE_INDICE_invalida');

  const heartbeat = (env.BACKUP_HEARTBEAT_URL || '').trim();
  if (heartbeat && !/^https:\/\/[^\s]+$/.test(heartbeat)) throw new ErroConfigBackup('BACKUP_HEARTBEAT_URL_invalida');

  return {
    destino,
    chavePublica,
    chaveIndice: Buffer.from(indice, 'hex'),
    heartbeat: heartbeat || null,
    emailAlerta: (env.BACKUP_EMAIL_ALERTA || '').trim() || null,
    arquivoEstado: (env.BACKUP_ESTADO || '').trim() || path.join(storageBase, 'backups', 'estado.json'),
    intervaloMs: inteiro(env.BACKUP_INTERVALO_MIN, 60, 1) * 60 * 1000,
    atrasoInicialMs: inteiro(env.BACKUP_ATRASO_INICIAL_S, 120, 0) * 1000,
    drenagemMs: inteiro(env.BACKUP_DRENAGEM_S, 15, 1) * 1000,
    // Só para testes automatizados: intervalo em ms (ignorado em produção).
    intervaloTesteMs: env.NODE_ENV !== 'production' && env.BACKUP_INTERVALO_TESTE_MS ? inteiro(env.BACKUP_INTERVALO_TESTE_MS, 0, 100) : null
  };
}

/**
 * BACKUP_ATIVO=true com configuração inválida: o backup fica desligado (o
 * servidor nunca cai por isso), mas a falha precisa chegar a alguém agora,
 * não só quando o monitor perceber a falta de batidas. Só o código do erro.
 * Nunca lança: roda em segundo plano.
 */
function alertarConfiguracaoInvalida({ env, codigo, log, enviarEmail }) {
  const resumo = `Backup DESATIVADO por configuracao invalida: ${codigo}`;
  const heartbeat = (env.BACKUP_HEARTBEAT_URL || '').trim();
  const email = (env.BACKUP_EMAIL_ALERTA || '').trim();
  Promise.resolve().then(async () => {
    try { await log('erro', resumo); } catch { /* log indisponível */ }
    if (/^https:\/\/[^\s]+$/.test(heartbeat)) {
      try { await fetch(`${heartbeat.replace(/\/$/, '')}/fail`, { method: 'POST', body: resumo, signal: AbortSignal.timeout(10000) }); }
      catch { console.error('  [backup] aviso: heartbeat indisponivel'); }
    }
    if (email && enviarEmail) {
      try { await enviarEmail(email, 'AGEMOB — backup desativado por configuracao invalida', resumo); }
      catch { console.error('  [backup] aviso: e-mail de alerta nao enviado'); }
    }
  }).catch(() => {});
}

function criarNotificador({ heartbeat, emailAlerta, log, enviarEmail }) {
  return async function notificar(evento) {
    // Só códigos e contagens — nunca caminhos, nomes, conteúdo ou chaves.
    const resumo = evento.tipo === 'sucesso'
      ? `Backup ${evento.situacao}: ${evento.estatisticas.documentos} documentos, ${evento.estatisticas.arquivos} arquivos (${evento.estatisticas.enviados} novos)`
        + (evento.pendencias.length ? `; pendencias: ${[...new Set(evento.pendencias)].join(',')}` : '')
      : `Backup FALHOU: ${evento.codigo}` + (evento.divergencias ? ` (${[...new Set(evento.divergencias)].join(',')})` : '')
        + (evento.falhasSeguidas ? `; falhas seguidas: ${evento.falhasSeguidas}` : '');
    if (evento.tipo === 'sucesso') console.log(`  [backup] ${resumo}`); else console.error(`  [backup] ${resumo}`);
    try { await log(evento.tipo === 'sucesso' ? 'backup' : 'erro', resumo); } catch { /* log indisponível não interrompe */ }
    if (heartbeat) {
      try {
        await fetch(evento.tipo === 'sucesso' ? heartbeat : `${heartbeat.replace(/\/$/, '')}/fail`, {
          method: 'POST', body: resumo, signal: AbortSignal.timeout(10000)
        });
      } catch { console.error('  [backup] aviso: heartbeat indisponivel'); }
    }
    if (evento.tipo !== 'sucesso' && emailAlerta && enviarEmail) {
      try { await enviarEmail(emailAlerta, 'AGEMOB — falha no backup', resumo); }
      catch { console.error('  [backup] aviso: e-mail de alerta nao enviado'); }
    }
  };
}

/**
 * @returns {{ ativo, middleware, operacoes, orquestrador, iniciar, encerrar, erroConfiguracao }}
 */
function configurarBackup({ env = process.env, db, storageBase, log = async () => {}, enviarEmail = null, confianca, versaoApp }) {
  const desligado = (erroConfiguracao = null) => ({
    ativo: false, erroConfiguracao,
    middleware: (_req, _res, next) => next(),
    middlewareErros: (err, _req, _res, next) => next(err),
    instalarDesligamentoSeguro() {},
    operacoes: null, orquestrador: null,
    iniciar() {}, async encerrar() { return true; },
    status: () => ({ ativo: false, erroConfiguracao })
  });
  if (env.BACKUP_ATIVO !== 'true') return desligado();

  let cfg;
  try { cfg = lerConfiguracao(env, { storageBase }); }
  catch (e) {
    const codigo = (e instanceof ErroConfigBackup || e.name === 'ErroDestino') && e.codigo ? e.codigo : 'configuracao_invalida';
    console.error(`  [backup] DESATIVADO por configuracao invalida (${codigo}).`);
    alertarConfiguracaoInvalida({ env, codigo, log, enviarEmail });
    return desligado(codigo);
  }

  const operacoes = criarOperacoesCriticas({
    aoExpirar: (rotulo) => console.error(`  [backup] aviso: operacao critica sem resposta liberada por tempo (${rotulo})`)
  });
  const orquestrador = criarOrquestrador({
    db, storageBase, operacoes, destino: cfg.destino, chavePublica: cfg.chavePublica, chaveIndice: cfg.chaveIndice,
    arquivoEstado: cfg.arquivoEstado, confianca, versaoApp,
    notificar: criarNotificador({ heartbeat: cfg.heartbeat, emailAlerta: cfg.emailAlerta, log, enviarEmail }),
    intervaloMs: cfg.intervaloTesteMs || cfg.intervaloMs,
    atrasoInicialMs: cfg.intervaloTesteMs ? cfg.intervaloTesteMs : cfg.atrasoInicialMs,
    drenagemMs: cfg.drenagemMs,
    ...(cfg.intervaloTesteMs ? { esperasRetentativaMs: [cfg.intervaloTesteMs] } : {})
  });

  return {
    ativo: true, erroConfiguracao: null,
    middleware: operacoes.middleware(),
    middlewareErros: operacoes.middlewareErros(),
    operacoes, orquestrador,
    iniciar() {
      orquestrador.iniciar();
      console.log(`  [backup] ativo (destino: ${cfg.destino.tipo}, intervalo: ${Math.round((cfg.intervaloTesteMs || cfg.intervaloMs) / 60000) || '<1'} min)`);
    },
    encerrar,
    instalarDesligamentoSeguro,
    status
  };

  /**
   * Situação para o monitoramento (Super Admin): só códigos, contagens e
   * datas — nunca chaves de objeto, caminhos, nomes ou credenciais.
   */
  function status() {
    const { emExecucao, falhasSeguidas, ultimoResultado: r } = orquestrador.estado();
    let ultimoSucessoEm = null, situacaoEstado = null;
    try {
      const e = JSON.parse(fs.readFileSync(cfg.arquivoEstado, 'utf8'));
      ultimoSucessoEm = typeof e.ultimoSucessoEm === 'string' ? e.ultimoSucessoEm : null;
      situacaoEstado = typeof e.situacao === 'string' ? e.situacao : null;
    } catch { /* sem estado ainda (antes do primeiro backup) */ }
    return {
      ativo: true, erroConfiguracao: null, destino: cfg.destino.tipo,
      intervaloMin: Math.round((cfg.intervaloTesteMs || cfg.intervaloMs) / 60000),
      emExecucao, falhasSeguidas, ultimoSucessoEm, situacaoUltimoSucesso: situacaoEstado,
      ultimaExecucao: r ? {
        situacao: r.situacao, codigo: r.codigo || null,
        series: r.series || [], seriesNaoProtegidas: (r.seriesNaoProtegidas || []).map(x => x.serie),
        estatisticas: r.estatisticas || null
      } : null
    };
  }

  /**
   * Desligamento seguro: em paralelo, interrompe o backup (no próximo ponto
   * seguro) e fecha a porta das operações críticas — novas escritas recebem
   * 503 e as ativas terminam. Resolve true se tudo terminou no prazo.
   */
  async function encerrar(timeoutMs = 25000) {
    try {
      const [backupParou, operacoesTerminaram] = await Promise.all([orquestrador.parar(timeoutMs), operacoes.encerrar(timeoutMs)]);
      return backupParou && operacoesTerminaram;
    } catch { return false; }
  }

  /**
   * SIGTERM/SIGINT (o Render envia SIGTERM e mata o processo cerca de 30 s
   * depois). Só é instalado com o backup ativo. Sempre termina o processo,
   * mesmo se algo falhar no caminho.
   */
  function instalarDesligamentoSeguro({ servidorHttp, processo = process, sair = (c) => process.exit(c), timeoutMs = 25000, folgaMs = 3000 }) {
    let encerrando = false;
    const aoSinal = async (sinal) => {
      if (encerrando) return;
      encerrando = true;
      console.log(`  [backup] ${sinal} recebido: encerrando com seguranca...`);
      const forcar = setTimeout(() => sair(0), timeoutMs + folgaMs);
      if (forcar.unref) forcar.unref();
      const limpo = await encerrar(timeoutMs);
      if (!limpo) console.error('  [backup] aviso: encerramento sem concluir todas as operacoes criticas');
      if (!servidorHttp) return sair(0);
      // close() espera conexões abertas (ex.: SSE); a folga garante a saída.
      servidorHttp.close(() => sair(0));
      const folga = setTimeout(() => sair(0), folgaMs);
      if (folga.unref) folga.unref();
    };
    processo.on('SIGTERM', () => aoSinal('SIGTERM'));
    processo.on('SIGINT', () => aoSinal('SIGINT'));
  }
}

module.exports = { configurarBackup, lerConfiguracao, ErroConfigBackup };
