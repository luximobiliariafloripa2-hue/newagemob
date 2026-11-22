'use strict';

/**
 * Homologação real do backup no Backblaze B2 — SOMENTE dados fictícios.
 *
 *   node scripts/backup/homologar-b2.js                 → mostra o plano (nada é enviado)
 *   node scripts/backup/homologar-b2.js --ensaio-local  → ensaio completo no simulador S3
 *                                                         local (127.0.0.1, sem rede externa)
 *   node scripts/backup/homologar-b2.js --enviar        → homologação real no B2 (chave v4,
 *                                                         com readFileRetentions)
 *
 * Isolamento:
 *  - dados fictícios gerados numa pasta temporária NOVA, fora do projeto e do
 *    Dropbox; nunca lê DATA_DIR/STORAGE_DIR nem qualquer banco ou documento real;
 *  - par de chaves do backup e chave de índice EXCLUSIVOS desta execução, só em
 *    memória (descartados ao final: os objetos de teste ficam ilegíveis);
 *  - TODA operação (inclusive a checagem de acesso) vai para
 *    homologacao/<execucao>/… — o adaptador abaixo recusa chave fora do prefixo;
 *  - Object Lock GOVERNANCE: 1 dia no 1º backup; no 2º, a proteção dos
 *    documentos ESTENDE a trava deles para 2 dias (lida antes e depois).
 *
 * Não apaga, não sobrescreve (HEAD antes do PUT, nomes únicos por execução),
 * nunca reduz retenção e não altera configuração nem regras do bucket.
 *
 * Credenciais: digitadas sem eco no terminal (exige terminal interativo); nunca
 * por argumento, variável de ambiente ou arquivo, e nunca impressas.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const readline = require('readline');
const Datastore = require('nedb-promises');

const { criarOperacoesCriticas } = require('../../src/services/backup/OperacoesCriticas');
const { criarOrquestrador } = require('../../src/services/backup/BackupOrquestrador');
const { criarDestinoS3 } = require('../../src/services/backup/BackupDestinoS3');
const cripto = require('../../src/services/backup/BackupCripto');
const { restaurar, listarManifestos } = require('../../src/services/backup/BackupRestauracao');
const { assinarFicticia, ED_KEYID, ED_PEM } = require('../../tests/apoio/backup-ficticio');
const { criarSimuladorS3 } = require('../../tests/apoio/simulador-s3');
const { lerSenha } = require('./senha');

const B2 = {
  endpoint: 'https://s3.us-east-005.backblazeb2.com',
  regiao: 'us-east-005',
  bucket: 'agemob-backup-prod'
};
const LOCK_MODO = 'GOVERNANCE';
const LOCK_DIAS = 1;            // trava inicial de todo objeto de teste
const LOCK_DIAS_EXTENSAO = 2;   // trava dos documentos depois da extensão (2º backup)
const DIA_MS = 86400000;
const RAIZ = path.resolve(__dirname, '..', '..');
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const agora = () => new Date().toISOString();

function perguntar(rotulo) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  return new Promise(r => rl.question(rotulo, (resp) => { rl.close(); r(resp.trim()); }));
}

/** Prende todas as operações ao prefixo de homologação e conta as chamadas. */
function comPrefixo(destino, prefixo, contagem, politica) {
  const p = prefixo + '/';
  const tirar = (k) => {
    if (!k.startsWith(p)) throw new Error('chave_fora_do_prefixo_de_homologacao');
    return k.slice(p.length);
  };
  return {
    tipo: destino.tipo + '+prefixo',
    // Na homologação TODA trava é de LOCK_DIAS (nunca os prazos de produção),
    // inclusive as extensões feitas pela proteção dos documentos.
    // politica.dias = 1 no 1º backup e 2 no 2º (para demonstrar a extensão).
    get retencao() {
      const d = politica.dias;
      return destino.retencao
        ? { ...destino.retencao, folgaDias: 0, dias: { horario: d, diario: d, semanal: d, mensal: d, arquivos: d } }
        : null;
    },
    async lerRetencao(k) { contagem.retencao++; return destino.lerRetencao(p + k); },
    async garantirRetencao(k, ate) { contagem.retencao++; return destino.garantirRetencao(p + k, ate); },
    // Checagem de acesso DENTRO do prefixo (a do módulo listaria horario/ na raiz).
    async verificarAcesso() { contagem.listar++; await destino.listar(p); },
    async colocar(k, buf, op) { contagem.colocar++; contagem.bytesEnviados += buf.length; return destino.colocar(p + k, buf, op); },
    async obter(k) { contagem.obter++; return destino.obter(p + k); },
    async existe(k) { contagem.existe++; return destino.existe(p + k); },
    async listar(pre) { contagem.listar++; return (await destino.listar(p + (pre || ''))).map(tirar); }
  };
}

function listarArquivos(base) {
  const saida = [];
  (function andar(d) {
    for (const it of fs.readdirSync(d, { withFileTypes: true })) {
      const abs = path.join(d, it.name);
      if (it.isDirectory()) andar(abs); else saida.push(path.relative(base, abs).split(path.sep).join('/'));
    }
  })(base);
  return saida.sort();
}

async function docsDe(arquivo) {
  const ds = Datastore.create({ filename: arquivo, corruptAlertThreshold: 0 });
  await ds.load();
  return (await ds.find({})).map(d => JSON.stringify(d, Object.keys(d).sort())).sort();
}

/** Compara banco e arquivos de origem com uma restauração. */
async function compararRestauracao(DATA, STORAGE, alvo, colecoes) {
  const diferencas = [];
  for (const n of colecoes) {
    const a = await docsDe(path.join(DATA, `${n}.db`));
    const b = await docsDe(path.join(alvo, 'data', `${n}.db`));
    if (JSON.stringify(a) !== JSON.stringify(b)) diferencas.push(`colecao:${n}`);
  }
  const origem = listarArquivos(STORAGE);
  const restaurados = listarArquivos(path.join(alvo, 'storage'));
  if (JSON.stringify(origem) !== JSON.stringify(restaurados)) diferencas.push('lista_de_arquivos');
  for (const rel of origem) {
    const r = path.join(alvo, 'storage', ...rel.split('/'));
    if (!fs.existsSync(r) || sha(fs.readFileSync(r)) !== sha(fs.readFileSync(path.join(STORAGE, ...rel.split('/'))))) diferencas.push(`arquivo:${rel}`);
  }
  return { arquivosConferidos: origem.length, diferencas };
}

async function main() {
  const enviar = process.argv.includes('--enviar');
  const ensaio = process.argv.includes('--ensaio-local');
  const execucao = `${agora().replace(/[-:]/g, '').replace(/\..*/, '')}-${crypto.randomBytes(3).toString('hex')}`;
  const prefixo = `homologacao/${execucao}`;

  console.log('== Homologação do backup AGEMOB (dados fictícios) ==');
  console.log(`Destino:        ${enviar ? `${B2.endpoint}  bucket ${B2.bucket}` : ensaio ? 'simulador S3 local (127.0.0.1, sem rede externa)' : '—'}`);
  console.log(`Prefixo:        ${prefixo}/`);
  console.log(`Object Lock:    ${LOCK_MODO}: ${LOCK_DIAS} dia no envio; documentos estendidos para ${LOCK_DIAS_EXTENSAO} dias no 2º backup`);
  console.log('Dados:          4 autorizações fictícias (3 no 1º backup + 1 no 2º), ~30 objetos, < 1 MB');
  if (!enviar && !ensaio) {
    console.log('\nNada foi feito. Use --ensaio-local (sem rede) ou --enviar (Backblaze B2).');
    return 0;
  }

  // ---------- pasta temporária isolada ----------
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agemob-homolog-b2-'));
  const tmpAbs = path.resolve(tmp);
  if (tmpAbs.startsWith(RAIZ + path.sep) || /dropbox/i.test(tmpAbs)) throw new Error('pasta_temporaria_insegura');
  const DATA = path.join(tmp, 'data'), STORAGE = path.join(tmp, 'storage');
  fs.mkdirSync(DATA); fs.mkdirSync(STORAGE);
  console.log(`Pasta local:    ${tmp}`);

  // ---------- destino ----------
  let base;
  let simulador = null;
  if (enviar) {
    if (!process.stdin.isTTY) throw new Error('execute num terminal interativo (janela própria do PowerShell)');
    console.log('\nCredencial da Application Key agemob-backup-servidor-v4 (cole com o botão direito; nada aparece na tela):');
    const chaveId = (await lerSenha('  applicationKeyId: ')).trim();
    const segredo = (await lerSenha('  applicationKey:   ')).trim();
    if (!/^[A-Za-z0-9]{12,40}$/.test(chaveId)) throw new Error('applicationKeyId_com_formato_inesperado');
    // Só ASCII visível: Ctrl+V no console clássico insere \x16 em vez de colar.
    if (!/^[\x21-\x7e]{20,100}$/.test(segredo)) throw new Error('applicationKey_com_formato_inesperado (cole com o botão direito)');
    const conf = await perguntar(`\nDigite ENVIAR para gravar ~30 objetos fictícios em ${B2.bucket}/${prefixo}/ (trava de ${LOCK_DIAS} dia; documentos estendidos para ${LOCK_DIAS_EXTENSAO}): `);
    if (conf !== 'ENVIAR') { console.log('Cancelado. Nada foi enviado.'); return 1; }
    base = criarDestinoS3({
      ...B2, chaveId, segredo,
      objectLock: LOCK_MODO,
      // Releitura da trava (exige readFileRetentions: chave v4).
      verificarRetencao: true,
      // O 1º segmento da chave é "homologacao": só ele recebe retenção.
      retencaoDias: { homologacao: LOCK_DIAS }
    });
  } else {
    // Ensaio: simulador S3 local (127.0.0.1) com o SDK real, Object Lock e
    // releitura da trava — exercita o mesmo caminho do envio real, sem rede.
    simulador = await criarSimuladorS3({ bucket: B2.bucket, chaves: { 'chave-ensaio-local': 'ok' } }).iniciar();
    base = criarDestinoS3({
      endpoint: simulador.url, regiao: B2.regiao, bucket: B2.bucket, chaveId: 'chave-ensaio-local', segredo: 'segredo-ensaio-local',
      objectLock: LOCK_MODO, verificarRetencao: true, retencaoDias: { homologacao: LOCK_DIAS }
    });
  }
  const contagem = { colocar: 0, obter: 0, existe: 0, listar: 0, retencao: 0, bytesEnviados: 0 };
  const politica = { dias: LOCK_DIAS };
  const destino = comPrefixo(base, prefixo, contagem, politica);
  // Lê a trava de todos os documentos de teste (GetObjectRetention, só leitura).
  const lerTravasDocumentos = async () => {
    const docs = await destino.listar('arquivos/');
    const travas = {};
    for (const k of docs) {
      const r = await destino.lerRetencao(k);
      travas[k] = { modo: r.modo, ate: r.ate ? r.ate.toISOString() : null };
    }
    return travas;
  };

  // ---------- chaves exclusivas do teste (só memória) ----------
  const senhaTemp = crypto.randomBytes(24).toString('base64');
  const par = cripto.gerarParDeChaves(senhaTemp);
  const chavePublica = cripto.carregarChavePublica(par.chavePublicaPem);
  const chavePrivada = cripto.carregarChavePrivada(par.chavePrivadaPemCifrada, senhaTemp);
  const chaveIndice = crypto.randomBytes(32);

  // ---------- dados fictícios ----------
  const colecoes = ['autorizacoes', 'imobiliarias', 'logs', 'pagamentos'];
  const db = {};
  for (const n of colecoes) db[n] = Datastore.create({ filename: path.join(DATA, `${n}.db`), autoload: true });
  const amb = {
    db,
    escrever(rel, buf) { const a = path.join(STORAGE, ...rel.split('/')); fs.mkdirSync(path.dirname(a), { recursive: true }); fs.writeFileSync(a, buf); }
  };
  await db.imobiliarias.insert({ nome: 'Imobiliária Ficta de Homologação', email: 'homolog@teste.invalid', ficticio: true });
  await db.logs.insert({ tipo: 'homologacao', mensagem: 'dados ficticios', em: agora() });
  const umaHoraAtras = () => new Date(Date.now() - 3600 * 1000).toISOString(); // fora da janela transitória
  for (let i = 1; i <= 3; i++) await assinarFicticia(amb, `HOMOLOG-${execucao.slice(-6)}-${i}`, { assinadoEm: umaHoraAtras() });

  const orq = criarOrquestrador({
    db, storageBase: STORAGE, operacoes: criarOperacoesCriticas(), destino,
    chavePublica, chaveIndice, arquivoEstado: path.join(tmp, 'estado.json'),
    confianca: () => ({ chavesDossie: [{ keyId: ED_KEYID, pem: ED_PEM, origem: 'atual' }], tsaRaizesPem: null }),
    notificar: async () => {}, drenagemMs: 3000, versaoApp: 'homologacao-b2'
  });

  const relatorio = { execucao, prefixo, destino: enviar ? { ...B2 } : 'ensaio-local', objectLock: { modo: LOCK_MODO, dias: LOCK_DIAS }, etapas: {} };
  const etapa = async (nome, fn) => {
    const t0 = Date.now();
    process.stdout.write(`\n[${nome}] … `);
    const r = await fn();
    relatorio.etapas[nome] = { ...r, ms: Date.now() - t0 };
    console.log(`ok (${Date.now() - t0} ms)`);
    return r;
  };
  const exigir = (cond, codigo) => { if (!cond) throw new Error(codigo); };

  // 1. primeiro backup (todas as séries)
  const r1 = await etapa('backup-1', async () => {
    const r = await orq.executar();
    exigir(r.situacao === 'integro', `backup_1_${r.situacao}_${r.codigo || ''}`);
    return { situacao: r.situacao, series: r.series, estatisticas: r.estatisticas, manifestos: r.manifestos };
  });

  // 1b. trava ANTES da extensão (lida do destino)
  const antes = await etapa('retencao-antes', async () => {
    const travas = await lerTravasDocumentos();
    const lista = Object.values(travas);
    exigir(lista.length > 0 && lista.every(t => t.modo === LOCK_MODO && t.ate), 'trava_inicial_ausente');
    exigir(lista.every(t => Date.parse(t.ate) <= Date.now() + LOCK_DIAS * DIA_MS + 5 * 60000), 'trava_inicial_alem_de_1_dia');
    return { documentos: lista.length, travas };
  });

  // 2. segundo backup incremental (1 autorização nova; arquivos repetidos não são
  // reenviados). Agora a série exige 2 dias: a proteção ESTENDE a trava dos documentos.
  await assinarFicticia(amb, `HOMOLOG-${execucao.slice(-6)}-4`, { assinadoEm: umaHoraAtras() });
  politica.dias = LOCK_DIAS_EXTENSAO;
  let inicioR2 = 0;
  const r2 = await etapa('backup-2-incremental', async () => {
    inicioR2 = Date.now();
    const r = await orq.executar();
    exigir(r.situacao === 'integro', `backup_2_${r.situacao}_${r.codigo || ''}`);
    exigir(r.seriesNaoProtegidas.length === 0, 'backup_2_series_nao_protegidas');
    return { situacao: r.situacao, series: r.series, estatisticas: r.estatisticas, manifestos: r.manifestos };
  });

  // 2b. trava DEPOIS da extensão: maior ou igual à anterior, mesmo modo, até >= 2 dias
  await etapa('retencao-depois', async () => {
    const depois = await lerTravasDocumentos();
    const comparacao = Object.entries(antes.travas).map(([k, a]) => ({ objeto: k, antes: a.ate, depois: depois[k] && depois[k].ate, modo: depois[k] && depois[k].modo }));
    exigir(comparacao.every(c => c.depois && Date.parse(c.depois) >= Date.parse(c.antes)), 'retencao_reduzida_ou_ausente');
    exigir(comparacao.every(c => c.modo === LOCK_MODO), 'modo_alterado');
    exigir(Object.values(depois).every(t => Date.parse(t.ate) >= inicioR2 + LOCK_DIAS_EXTENSAO * DIA_MS - 1000), 'documento_sem_extensao');
    exigir(Object.values(depois).every(t => Date.parse(t.ate) <= Date.now() + LOCK_DIAS_EXTENSAO * DIA_MS + 5 * 60000), 'extensao_alem_de_2_dias');
    exigir(r2.estatisticas.retencoesEstendidas > 0, 'nenhuma_extensao_realizada');
    return { documentos: Object.keys(depois).length, estendidos: r2.estatisticas.retencoesEstendidas, comparacao };
  });

  // 4. listagem
  await etapa('listagem', async () => {
    const lista = await listarManifestos(destino);
    exigir(lista.length === r1.manifestos.length + r2.manifestos.length, 'quantidade_de_manifestos_inesperada');
    return { manifestos: lista.length };
  });

  // 5. restauração integral do último backup + comparação com a origem
  await etapa('restauracao-ultimo', async () => {
    const alvo = path.join(tmp, 'restaurado-ultimo');
    const rel = await restaurar({ destino, chavePrivada, chaveIndice, alvo });
    exigir(rel.verificacao.ok === true, 'verificacao_pos_restauracao_falhou');
    const cmp = await compararRestauracao(DATA, STORAGE, alvo, colecoes);
    exigir(cmp.diferencas.length === 0, 'restauracao_difere_da_origem:' + cmp.diferencas.join(','));
    return { manifesto: rel.manifesto, situacaoNoBackup: rel.situacaoNoBackup, colecoes: rel.colecoes, arquivos: rel.arquivos, nedbOk: rel.verificacao.nedbOk, ...cmp };
  });

  // 6. restauração de um ponto anterior (backup 1, série mensal): 3 autorizações
  await etapa('restauracao-ponto-anterior', async () => {
    const alvo = path.join(tmp, 'restaurado-anterior');
    const chave = r1.manifestos.find(m => m.startsWith('mensal/')) || r1.manifestos[0];
    const rel = await restaurar({ destino, chavePrivada, chaveIndice, alvo, manifesto: chave });
    exigir(rel.verificacao.ok === true, 'verificacao_ponto_anterior_falhou');
    const autorizacoes = (await docsDe(path.join(alvo, 'data', 'autorizacoes.db'))).length;
    exigir(autorizacoes === 3, 'ponto_anterior_com_contagem_errada');
    return { manifesto: rel.manifesto, autorizacoes, arquivos: rel.arquivos };
  });

  // 7. (ensaio) todo objeto dentro do prefixo e nenhuma trava além de LOCK_DIAS
  if (simulador) {
    await etapa('isolamento-e-travas', async () => {
      const chaves = [...simulador.objetos.keys()];
      exigir(chaves.length > 0 && chaves.every(k => k.startsWith(prefixo + '/')), 'objeto_fora_do_prefixo');
      // Toda requisição (inclusive listagens) ficou dentro do prefixo.
      const foraDoPrefixo = simulador.registro.requisicoes.filter(q => q.chave
        ? !q.chave.startsWith(prefixo + '/')
        : !(new URLSearchParams(q.consulta).get('prefix') || '').startsWith(prefixo + '/'));
      exigir(foraDoPrefixo.length === 0, 'requisicao_fora_do_prefixo');
      const limite = Date.now() + LOCK_DIAS_EXTENSAO * DIA_MS + 5 * 60000;
      const travas = chaves.map(k => simulador.objetos.get(k).lock || {});
      exigir(travas.every(l => l.modo === LOCK_MODO && l.ate && Date.parse(l.ate) <= limite), 'trava_alem_do_prazo_de_homologacao');
      exigir(simulador.registro.exclusoes === 0 && simulador.registro.bypass === 0, 'exclusao_ou_bypass_detectado');
      return { objetos: chaves.length, foraDoPrefixo: 0, travaMaisLonga: new Date(Math.max(...travas.map(l => Date.parse(l.ate)))).toISOString(), exclusoes: 0, bypass: 0 };
    });
    await simulador.parar();
  }

  relatorio.chamadas = contagem;
  relatorio.concluidoEm = agora();
  relatorio.resultado = 'aprovado';
  const arqRel = path.join(tmp, 'relatorio-homologacao.json');
  fs.writeFileSync(arqRel, JSON.stringify(relatorio, null, 2));

  console.log('\n== RESULTADO: APROVADO ==');
  console.log(`Objetos gravados: ${contagem.colocar}  (${(contagem.bytesEnviados / 1024).toFixed(1)} KiB)`);
  console.log(`Chamadas: PUT ${contagem.colocar}, GET ${contagem.obter}, HEAD ${contagem.existe}, LIST ${contagem.listar}`);
  console.log(`Relatório (sem segredos): ${arqRel}`);
  if (enviar) {
    console.log(`\nConfira no painel do B2: Browse Files → ${B2.bucket} → ${prefixo}/ → clique num arquivo:`);
    console.log(`  documentos (arquivos/): ${LOCK_MODO} até ~${new Date(Date.now() + LOCK_DIAS_EXTENSAO * DIA_MS).toISOString().slice(0, 16)}Z (estendidos);`);
    console.log(`  bancos e manifestos: ${LOCK_MODO} até ~1 dia depois do envio.`);
  }
  console.log('As chaves deste teste foram descartadas; os objetos enviados são ilegíveis para qualquer um.');
  return 0;
}

main().then((c) => process.exit(c), (e) => {
  // Só o código do erro: nunca mensagem do provedor, chave ou caminho de dados.
  console.error(`\n== RESULTADO: FALHOU — ${(e && (e.codigo || e.message)) || 'erro'} ==`);
  process.exit(1);
});
