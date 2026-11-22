'use strict';

/**
 * Backup (Etapa 4C) — destino S3 compatível (Backblaze B2) com o SDK real
 * contra um simulador S3 local, e testes de regressão de segurança do
 * middleware e do desligamento. Só dados fictícios e credenciais de teste.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { EventEmitter } = require('events');
const express = require('express');

const { criarDestinoS3, classificarErro, RETENCAO_PADRAO_DIAS } = require('../src/services/backup/BackupDestinoS3');
const { criarOperacoesCriticas } = require('../src/services/backup/OperacoesCriticas');
const { listarManifestos } = require('../src/services/backup/BackupRestauracao');
const { configurarBackup, lerConfiguracao } = require('../src/services/backup');
const cripto = require('../src/services/backup/BackupCripto');
const { criarSimuladorS3 } = require('./apoio/simulador-s3');
const { PAR, CHAVE_PUBLICA, CHAVE_PRIVADA, ED_PEM, ED_KEYID, esperar, ate, ambiente, assinarFicticia } = require('./apoio/backup-ficticio');
const CONFIANCA = () => ({ chavesDossie: [{ keyId: ED_KEYID, pem: ED_PEM, origem: 'atual' }], tsaRaizesPem: null });

const SEGREDO = 'segredo-ficticio-de-teste-xyz';

async function simulador(t, op) {
  const sim = await criarSimuladorS3(op).iniciar();
  t.after(() => sim.parar());
  return sim;
}
const destinoS3 = (sim, extra = {}) => criarDestinoS3({
  endpoint: sim.url, regiao: 'us-west-004', bucket: sim.bucket, chaveId: 'chave-teste-id', segredo: SEGREDO,
  tentativas: 3, timeoutConexaoMs: 1000, timeoutRequisicaoMs: 2000, ...extra
});

// ── destino S3 ─────────────────────────────────────────────────────────

test('S3: gravar, ler, existir, listar paginado; Content-MD5 e Object Lock por prefixo; sem sobrescrita', async (t) => {
  const sim = await simulador(t);
  const agora = new Date('2026-11-22T12:00:00Z');
  const d = destinoS3(sim, { objectLock: 'GOVERNANCE', relogio: () => agora });
  await d.colocar('horario/banco/a.agbk', Buffer.from('um'));
  await d.colocar('mensal/banco/b.agbk', Buffer.from('dois'));
  await d.colocar('arquivos/c.agbk', Buffer.from('tres'));
  await d.colocar('diario/manifestos/d.agbk', Buffer.from('quatro'));
  assert.equal((await d.obter('mensal/banco/b.agbk')).toString(), 'dois');
  assert.equal(await d.existe('arquivos/c.agbk'), true);
  assert.equal(await d.existe('arquivos/inexistente.agbk'), false);
  assert.deepEqual(await d.listar(''), ['arquivos/c.agbk', 'diario/manifestos/d.agbk', 'horario/banco/a.agbk', 'mensal/banco/b.agbk'], 'paginação (2 por página)');
  assert.deepEqual(await d.listar('horario/'), ['horario/banco/a.agbk']);
  const dias = (k) => Math.round((Date.parse(sim.objetos.get(k).lock.ate) - agora.getTime()) / 86400000);
  assert.equal(sim.objetos.get('horario/banco/a.agbk').lock.modo, 'GOVERNANCE');
  assert.equal(dias('horario/banco/a.agbk'), 3);
  assert.equal(dias('diario/manifestos/d.agbk'), 35);
  assert.equal(dias('mensal/banco/b.agbk'), 365, 'mensal: padrão de 12 meses');
  assert.equal(dias('arquivos/c.agbk'), 30);
  assert.ok([...sim.objetos.values()].every(o => o.md5Recebido), 'Content-MD5 em todo envio');
  await assert.rejects(d.colocar('arquivos/c.agbk', Buffer.from('outro')), { codigo: 'objeto_ja_existe' });
  const cond = destinoS3(sim, { escritaCondicional: true });
  await assert.rejects(cond.colocar('arquivos/c.agbk', Buffer.from('outro')), { codigo: 'objeto_ja_existe' });
  assert.equal(sim.objetos.get('arquivos/c.agbk').corpo.toString(), 'tres', 'nada sobrescrito');
  await assert.rejects(d.obter('arquivos/nao-existe.agbk'), { codigo: 'objeto_inexistente' });
  assert.throws(() => criarDestinoS3({ endpoint: sim.url, regiao: 'r', bucket: 'b', chaveId: 'x', segredo: 'y', objectLock: 'QUALQUER' }), { codigo: 'object_lock_invalido' });
});

test('S3: o módulo não tem operação de exclusão nem forma de reduzir retenção', async (t) => {
  const fonte = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'backup', 'BackupDestinoS3.js'), 'utf8');
  // PutObjectRetention existe só para ESTENDER (garantirRetencao); bypass de
  // governance, legal hold, ciclo de vida e exclusão não podem existir.
  for (const proibido of ['DeleteObjectCommand', 'DeleteObjectsCommand', 'PutObjectLegalHoldCommand', 'PutBucketLifecycleConfigurationCommand', 'PutObjectLockConfigurationCommand', 'BypassGovernanceRetention']) {
    assert.ok(!fonte.includes(proibido), `${proibido} não pode existir no destino`);
  }
  const d = destinoS3(await simulador(t));
  assert.deepEqual(Object.keys(d).sort(), ['colocar', 'existe', 'garantirRetencao', 'lerRetencao', 'listar', 'obter', 'retencao', 'tipo', 'verificarAcesso']);
  assert.equal(d.retencao, null, 'sem Object Lock, sem proteção a aplicar');
});

test('S3: backup completo, incremental e restauração integral pelo destino simulado', async (t) => {
  const sim = await simulador(t);
  const amb = ambiente(t);
  const d = destinoS3(sim, { objectLock: 'COMPLIANCE' });
  await assinarFicticia(amb, 'S3A000001');
  await assinarFicticia(amb, 'S3B000002');
  const orq = amb.orquestrador({ destino: d });
  const r1 = await orq.executar();
  assert.equal(r1.situacao, 'integro', JSON.stringify(r1));
  assert.equal((await orq.executar()).estatisticas.enviados, 0, 'incremental');
  assert.equal(sim.registro.exclusoes, 0);
  // Banco e manifesto vão comprimidos dentro da cifra (cabeçalho cmp=gzip).
  const chaveBanco = [...sim.objetos.keys()].find(k => k.startsWith('horario/banco/'));
  assert.equal(cripto.lerCabecalho(sim.objetos.get(chaveBanco).corpo).cab.cmp, 'gzip');
  const rel = await amb.restaurarEm('rest', { destino: d });
  assert.equal(rel.verificacao.ok, true, JSON.stringify(rel.verificacao));
  assert.equal(rel.arquivos, 14);
});

test('S3: falhas transitórias do provedor são superadas pelas novas tentativas do SDK', async (t) => {
  const sim = await simulador(t);
  const amb = ambiente(t);
  await assinarFicticia(amb, 'S3T000001');
  sim.falhar({ metodo: 'PUT', acao: 'erro', status: 500, vezes: 2 });
  sim.falhar({ metodo: 'GET', acao: 'derrubar', vezes: 1 });
  const r = await amb.orquestrador({ destino: destinoS3(sim) }).executar();
  assert.equal(r.situacao, 'integro', JSON.stringify(r));
  assert.equal((await amb.restaurarEm('rest', { destino: destinoS3(sim) })).verificacao.ok, true);
});

test('S3: provedor fora do ar, conexão recusada e timeout falham com código estável; recuperação depois', async (t) => {
  const sim = await simulador(t);
  const amb = ambiente(t);
  await assinarFicticia(amb, 'S3F000001');

  sim.falhar({ acao: 'erro', status: 503, vezes: 1000 });
  const r1 = await amb.orquestrador({ destino: destinoS3(sim, { tentativas: 2 }) }).executar();
  assert.equal(r1.situacao, 'falhou'); assert.equal(r1.codigo, 'destino_provedor_indisponivel');
  assert.equal(amb.eventos.at(-1).codigo, 'destino_provedor_indisponivel', 'alerta imediato');
  sim.limparFalhas();

  const recusado = criarDestinoS3({ endpoint: 'http://127.0.0.1:9', regiao: 'us-west-004', bucket: sim.bucket, chaveId: 'chave-teste-id', segredo: SEGREDO, tentativas: 1, timeoutConexaoMs: 500 });
  const r2 = await amb.orquestrador({ destino: recusado }).executar();
  assert.equal(r2.codigo, 'destino_conexao_falhou');

  sim.falhar({ acao: 'atraso', ms: 1500, vezes: 1000 });
  const r3 = await amb.orquestrador({ destino: destinoS3(sim, { tentativas: 1, timeoutRequisicaoMs: 300 }) }).executar();
  assert.equal(r3.codigo, 'destino_conexao_falhou');
  sim.limparFalhas();

  assert.ok(!fs.existsSync(amb.arquivoEstado), 'nenhuma falha avançou o estado');
  const r4 = await amb.orquestrador({ destino: destinoS3(sim) }).executar();
  assert.equal(r4.situacao, 'integro');
  assert.equal((await amb.restaurarEm('rest', { destino: destinoS3(sim) })).verificacao.ok, true);
});

test('S3: credenciais inválidas e bucket inexistente', async (t) => {
  const sim = await simulador(t);
  const amb = ambiente(t);
  await assinarFicticia(amb, 'S3C000001');
  const com = (extra) => amb.orquestrador({ destino: destinoS3(sim, { tentativas: 1, ...extra }) }).executar();
  // A checagem prévia (listagem) traz o código preciso antes de fechar a porta.
  assert.equal((await com({ chaveId: 'chave-desconhecida' })).codigo, 'destino_credenciais_invalidas');
  assert.equal((await com({ chaveId: 'chave-desconhecida', escritaCondicional: true })).codigo, 'destino_credenciais_invalidas');
  assert.equal((await com({ chaveId: 'chave-segredo-errado', escritaCondicional: true })).codigo, 'destino_credenciais_invalidas');
  assert.equal((await com({ bucket: 'bucket-que-nao-existe', escritaCondicional: true })).codigo, 'destino_bucket_inexistente');
  // Restauração com credencial de leitura inválida não vira "objeto ausente".
  const r = await amb.orquestrador({ destino: destinoS3(sim) }).executar();
  assert.equal(r.situacao, 'integro');
  await assert.rejects(amb.restaurarEm('rest', { destino: destinoS3(sim, { chaveId: 'chave-desconhecida', tentativas: 1 }) }), { codigo: 'destino_credenciais_invalidas' });
  assert.equal(sim.objetos.size > 0, true);
});

test('S3: resposta perdida após gravar (timeout) não quebra a escrita condicional; interrupção retomada', async (t) => {
  const sim = await simulador(t);
  const amb = ambiente(t);
  await assinarFicticia(amb, 'S3I000001');
  const d = destinoS3(sim, { escritaCondicional: true });
  // O manifesto chega ao bucket mas a conexão cai antes da resposta: o SDK
  // repete o PUT, recebe 412 e o orquestrador confere o conteúdo existente.
  sim.falhar({ metodo: 'PUT', prefixo: 'horario/manifestos/', acao: 'gravarEDerrubar', vezes: 1 });
  const r1 = await amb.orquestrador({ destino: d }).executar();
  assert.equal(r1.situacao, 'integro', JSON.stringify(r1));

  // Interrupção no meio (desligamento) com provedor lento → retomada.
  await assinarFicticia(amb, 'S3I000002');
  sim.falhar({ acao: 'atraso', ms: 40, vezes: 1000 });
  const orq = amb.orquestrador({ destino: d });
  const emCurso = orq.executar();
  await esperar(150);
  assert.equal(await orq.parar(10000), true);
  assert.equal((await emCurso).codigo, 'interrompido');
  sim.limparFalhas();
  const r3 = await amb.orquestrador({ destino: d }).executar();
  assert.equal(r3.situacao, 'integro');
  assert.equal((await amb.restaurarEm('rest', { destino: d })).verificacao.ok, true);
});

test('S3: configuração por ambiente, regras de produção e logs sem credenciais', async (t) => {
  const sim = await simulador(t);
  const amb = ambiente(t);
  await assinarFicticia(amb, 'S3L000001');
  const base = {
    BACKUP_ATIVO: 'true', BACKUP_DESTINO: 's3', BACKUP_S3_ENDPOINT: sim.url, BACKUP_S3_REGIAO: 'us-west-004',
    BACKUP_S3_BUCKET: sim.bucket, BACKUP_S3_CHAVE_ID: 'chave-teste-id', BACKUP_S3_SEGREDO: SEGREDO,
    BACKUP_CHAVE_PUBLICA: PAR.chavePublicaPem, BACKUP_CHAVE_INDICE: amb.chaveIndice.toString('hex'),
    BACKUP_ESTADO: path.join(amb.tmp, 'estado.json')
  };
  const saidas = [];
  const [origLog, origErr] = [console.log, console.error];
  console.log = (...a) => saidas.push(a.join(' ')); console.error = (...a) => saidas.push(a.join(' '));
  try {
    const erro = (env) => configurarBackup({ db: amb.db, storageBase: amb.STORAGE, env }).erroConfiguracao;
    assert.equal(erro({ ...base, NODE_ENV: 'production' }), 'BACKUP_S3_ENDPOINT_invalido', 'http recusado em produção');
    assert.equal(erro({ ...base, NODE_ENV: 'production', BACKUP_S3_ENDPOINT: 'https://s3.us-west-004.backblazeb2.com' }), 'object_lock_obrigatorio_em_producao');
    const prod = { ...base, NODE_ENV: 'production', BACKUP_S3_ENDPOINT: 'https://s3.us-west-004.backblazeb2.com', BACKUP_S3_OBJECT_LOCK: 'governance' };
    assert.equal(erro(prod), 'verificacao_de_retencao_obrigatoria_em_producao', 'produção exige reler a retenção (chave com readFileRetentions)');
    assert.equal(erro({ ...prod, BACKUP_S3_VERIFICAR_RETENCAO: 'true' }), null, 'produção válida com https + Object Lock + verificação');
    assert.equal(erro({ ...base, BACKUP_S3_LOCK_FOLGA_DIAS: '31' }), 'BACKUP_S3_LOCK_FOLGA_DIAS_invalida');
    assert.equal(erro({ ...base, BACKUP_S3_LOCK_FOLGA_DIAS: '-1' }), 'numero_invalido');
    assert.equal(erro({ ...base, BACKUP_S3_SEGREDO: '' }), 'BACKUP_S3_SEGREDO_ausente');
    assert.equal(erro({ ...base, BACKUP_S3_BUCKET: 'Bucket_Invalido' }), 'BACKUP_S3_BUCKET_invalido');
    assert.equal(erro({ ...base, BACKUP_S3_OBJECT_LOCK: 'talvez' }), 'BACKUP_S3_OBJECT_LOCK_invalido');
    assert.equal(erro({ ...base, BACKUP_S3_LOCK_DIAS_MENSAL: '99999' }), 'retencao_excessiva');
    assert.equal(configurarBackup({ db: amb.db, storageBase: amb.STORAGE, env: { ...base, BACKUP_S3_ENDPOINT: sim.url } }).ativo, true);

    // Execução real pela configuração, com sucesso e com credencial errada.
    const logs = [];
    const ok = configurarBackup({ db: amb.db, storageBase: amb.STORAGE, confianca: CONFIANCA, env: base, log: async (tipo, msg) => logs.push(`${tipo} ${msg}`) });
    assert.equal((await ok.orquestrador.executar()).situacao, 'integro');
    const ruim = configurarBackup({ db: amb.db, storageBase: amb.STORAGE, confianca: CONFIANCA, env: { ...base, BACKUP_S3_CHAVE_ID: 'chave-segredo-errado', BACKUP_S3_ESCRITA_CONDICIONAL: 'true', BACKUP_ESTADO: path.join(amb.tmp, 'estado2.json') }, log: async (tipo, msg) => logs.push(`${tipo} ${msg}`) });
    assert.equal((await ruim.orquestrador.executar()).codigo, 'destino_credenciais_invalidas');
    const tudo = [...saidas, ...logs].join('\n');
    assert.match(tudo, /Backup integro/); assert.match(tudo, /destino_credenciais_invalidas/);
    for (const segredo of [SEGREDO, 'chave-teste-id', 'chave-segredo-errado', amb.chaveIndice.toString('hex'), sim.bucket, 'S3L000001', 'Pessoa Ficta']) {
      assert.ok(!tudo.includes(segredo), `log expõe "${segredo}"`);
    }
  } finally { console.log = origLog; console.error = origErr; }
});

test('S3: classificação de erros não depende da mensagem do provedor', () => {
  assert.equal(classificarErro({ name: 'InvalidAccessKeyId', message: 'chave X do bucket Y' }).codigo, 'credenciais_invalidas');
  assert.equal(classificarErro({ name: 'TimeoutError' }).codigo, 'conexao_falhou');
  assert.equal(classificarErro({ code: 'ECONNRESET' }).codigo, 'conexao_falhou');
  assert.equal(classificarErro({ $metadata: { httpStatusCode: 502 } }).codigo, 'provedor_indisponivel');
  assert.equal(classificarErro({ name: 'PreconditionFailed' }).codigo, 'objeto_ja_existe');
  assert.equal(classificarErro({ name: 'NoSuchBucket', $metadata: { httpStatusCode: 404 } }).codigo, 'bucket_inexistente', 'regressão: 404 genérico não pode mascarar');
  assert.equal(classificarErro(new Error('qualquer')).message, 'erro_destino');
});

// ── concorrência real via HTTP: assinatura + pagamento + backup ─────────

test('concorrência HTTP: assinaturas e pagamentos simultâneos com backups — todo manifesto é coerente', async (t) => {
  const sim = await simulador(t);
  const amb = ambiente(t);
  const app = express();
  app.use(express.json());
  app.use(amb.operacoes.middleware());
  app.post('/assinar/:codigo', async (req, res) => { await assinarFicticia(amb, req.params.codigo, { pausa: 8 }); res.json({ ok: true }); });
  // Pagamento: duas coleções com await no meio (como liberarPlano).
  app.post('/pagar/:id', async (req, res) => {
    await amb.db.pagamentos.insert({ _id: req.params.id, status: 'approved' });
    await esperar(10);
    await amb.db.imobiliarias.insert({ _id: 'imob-' + req.params.id, planoAtivo: true, pedido: req.params.id });
    res.json({ ok: true });
  });
  app.use(amb.operacoes.middlewareErros());
  const srv = http.createServer(app).listen(0); t.after(() => srv.close());
  const url = `http://127.0.0.1:${srv.address().port}`;
  const orq = amb.orquestrador({ destino: destinoS3(sim) });

  const requisicoes = [];
  for (let i = 0; i < 16; i++) {
    requisicoes.push(esperar(i * 9).then(() => fetch(`${url}/assinar/HTTP${String(i).padStart(5, '0')}`, { method: 'POST' })));
    requisicoes.push(esperar(i * 9 + 4).then(() => fetch(`${url}/pagar/p${i}`, { method: 'POST' })));
  }
  const resultados = [];
  for (let k = 0; k < 4; k++) { await esperar(35); resultados.push(await orq.executar()); }
  const respostas = await Promise.all(requisicoes);
  assert.ok(respostas.every(r => r.status === 200), 'nenhuma requisição recusada ou perdida');
  resultados.push(await orq.executar());
  assert.ok(resultados.every(r => r.situacao === 'integro'), JSON.stringify(resultados.map(r => r.codigo || r.situacao)));

  const d = destinoS3(sim);
  for (const [i, m] of (await listarManifestos(d, 'horario')).entries()) {
    const rel = await amb.restaurarEm(`r${i}`, { destino: d, manifesto: m });
    assert.equal(rel.verificacao.ok, true);
    const ler = (n) => fs.readFileSync(path.join(amb.tmp, `r${i}`, 'data', `${n}.db`), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
    const pagos = ler('pagamentos').map(p => p._id).sort();
    const liberados = ler('imobiliarias').map(x => x.pedido).sort();
    assert.deepEqual(pagos, liberados, `manifesto ${i}: pagamento sem plano liberado (estado intermediário)`);
  }
});

// ── middleware: regressões de segurança ────────────────────────────────

test('middleware: exceções (síncrona, assíncrona, com resposta iniciada) liberam a concessão', async (t) => {
  const op = criarOperacoesCriticas();
  const app = express();
  app.use(op.middleware());
  app.post('/sync', () => { throw new Error('falha ficticia'); });
  app.post('/async', async () => { await esperar(5); throw new Error('falha ficticia'); });
  app.post('/parcial', async (_req, res) => { res.write('{"a":'); await esperar(5); throw new Error('falha ficticia'); });
  app.use(op.middlewareErros());
  app.use((err, _req, res, next) => (res.headersSent ? next(err) : res.status(500).json({ erro: 'x' })));
  const srv = http.createServer(app).listen(0); t.after(() => srv.close());
  const url = `http://127.0.0.1:${srv.address().port}`;
  const original = console.error; console.error = () => {};
  try {
    for (const p of ['/sync', '/async', '/parcial']) {
      await fetch(url + p, { method: 'POST' }).then(r => r.text()).catch(() => {});
      await ate(() => op.estado().ativas === 0, 2000);
    }
  } finally { console.error = original; }
});

test('middleware: conexão fechada sem resposta libera após a carência; requisições nunca esperam além da drenagem', async (t) => {
  const avisos = [];
  const op = criarOperacoesCriticas({ carenciaAposFecharMs: 300, aoExpirar: (r) => avisos.push(r) });
  const app = express();
  app.use(op.middleware());
  app.post('/nunca-responde', () => {});          // handler que vaza
  app.post('/rapida', (_req, res) => res.json({ ok: true }));
  const srv = http.createServer(app).listen(0); t.after(() => { srv.closeAllConnections(); srv.close(); });
  const url = `http://127.0.0.1:${srv.address().port}`;

  const ctrl = new AbortController();
  fetch(url + '/nunca-responde', { method: 'POST', signal: ctrl.signal }).catch(() => {});
  await ate(() => op.estado().ativas === 1);
  // Concessão vazada + porta fechando: a requisição nova espera só até a drenagem expirar.
  const porta = op.fecharParaCaptura(250);
  const inicio = Date.now();
  const nova = fetch(url + '/rapida', { method: 'POST' });
  const p = await porta;
  assert.equal(p.ok, false, 'drenagem expira com a concessão vazada');
  p.reabrir();
  assert.equal((await nova).status, 200);
  assert.ok(Date.now() - inicio < 1500, 'requisição não ficou presa');
  // Cliente desiste → depois da carência a concessão vazada é liberada (com aviso).
  ctrl.abort();
  await ate(() => op.estado().ativas === 0, 3000);
  assert.ok(avisos.some(a => a.includes('fechada_sem_resposta')));
});

test('SIGTERM: espera a operação em andamento, recusa novas com 503 e sempre encerra', async (t) => {
  const amb = ambiente(t);
  const env = {
    BACKUP_ATIVO: 'true', BACKUP_DESTINO: 'sistema_arquivos', BACKUP_DESTINO_DIR: amb.DESTINO,
    BACKUP_CHAVE_PUBLICA: PAR.chavePublicaPem, BACKUP_CHAVE_INDICE: amb.chaveIndice.toString('hex')
  };
  const backup = configurarBackup({ db: amb.db, storageBase: amb.STORAGE, env });
  const app = express(); app.use(backup.middleware);
  let terminou = false;
  app.post('/assinar', async (_req, res) => { await esperar(200); terminou = true; res.json({ ok: true }); });
  app.post('/outra', (_req, res) => res.json({ ok: true }));
  const srv = http.createServer(app).listen(0);
  const url = `http://127.0.0.1:${srv.address().port}`;
  const processo = new EventEmitter();
  const saidas = [];
  const original = console.log; console.log = () => {};
  t.after(() => { console.log = original; srv.closeAllConnections(); srv.close(); });
  backup.instalarDesligamentoSeguro({ servidorHttp: srv, processo, sair: (c) => saidas.push(c), timeoutMs: 2000, folgaMs: 300 });

  const emCurso = fetch(url + '/assinar', { method: 'POST' });
  await ate(() => backup.operacoes.estado().ativas === 1);
  processo.emit('SIGTERM');
  processo.emit('SIGTERM'); // repetido: ignorado
  assert.equal((await fetch(url + '/outra', { method: 'POST' })).status, 503);
  assert.equal((await emCurso).status, 200, 'operação em andamento concluída');
  await ate(() => saidas.length > 0, 3000);
  assert.ok(terminou);
  assert.equal(saidas[0], 0);

  // Operação que nunca termina: o processo sai mesmo assim (timeout + folga).
  const b2 = configurarBackup({ db: amb.db, storageBase: amb.STORAGE, env });
  const p2 = new EventEmitter(); const s2 = [];
  b2.instalarDesligamentoSeguro({ servidorHttp: null, processo: p2, sair: (c) => s2.push(c), timeoutMs: 200, folgaMs: 100 });
  b2.operacoes.executar('presa', () => new Promise(() => {}));
  p2.emit('SIGINT');
  await ate(() => s2.length > 0, 2000);
});

test('retenção padrão: política provisória (3/35/84/365/30); sem variável, nunca 1.826 dias', () => {
  assert.deepEqual(RETENCAO_PADRAO_DIAS, { horario: 3, diario: 35, semanal: 84, mensal: 365, arquivos: 30 });
  // Configuração de produção completa, SEM nenhuma BACKUP_S3_LOCK_DIAS_*: vale o padrão.
  const env = {
    NODE_ENV: 'production', BACKUP_DESTINO: 's3', BACKUP_S3_ENDPOINT: 'https://s3.us-east-005.backblazeb2.com',
    BACKUP_S3_REGIAO: 'us-east-005', BACKUP_S3_BUCKET: 'bucket-ficticio', BACKUP_S3_CHAVE_ID: 'id-ficticio', BACKUP_S3_SEGREDO: 'segredo-ficticio',
    BACKUP_S3_OBJECT_LOCK: 'GOVERNANCE', BACKUP_S3_VERIFICAR_RETENCAO: 'true',
    BACKUP_CHAVE_PUBLICA: PAR.chavePublicaPem, BACKUP_CHAVE_INDICE: 'ab'.repeat(32)
  };
  const ret = lerConfiguracao(env, { storageBase: 'storage-ficticio' }).destino.retencao;
  assert.deepEqual(ret.dias, { horario: 3, diario: 35, semanal: 84, mensal: 365, arquivos: 30 });
  assert.deepEqual([ret.modo, ret.folgaDias, ret.verificavel], ['GOVERNANCE', 2, true]);
  assert.ok(!Object.values(ret.dias).includes(1826), 'nenhum prazo de 5 anos por padrão');
  // Prazo maior só por decisão explícita (variável), limitado a 3653 dias.
  assert.equal(lerConfiguracao({ ...env, BACKUP_S3_LOCK_DIAS_MENSAL: '730' }, { storageBase: 'x' }).destino.retencao.dias.mensal, 730);
});

test('desligado por padrão: nenhum middleware ativo, nenhum sinal instalado', () => {
  const b = configurarBackup({ db: {}, storageBase: 'x', env: {} });
  const processo = new EventEmitter();
  b.instalarDesligamentoSeguro({ servidorHttp: null, processo });
  assert.equal(processo.listenerCount('SIGTERM'), 0);
  let passou = false; b.middlewareErros(new Error('e'), {}, {}, (e) => { passou = e instanceof Error; });
  assert.ok(passou);
});

test('criptografia: bomba de descompressão forjada é recusada', () => {
  const zlib = require('zlib');
  const enorme = Buffer.alloc(8 * 1024 * 1024); // 8 MiB de zeros → gzip pequeno
  const objeto = cripto.cifrar(enorme, CHAVE_PUBLICA, 'horario/manifestos/x.agbk', { comprimir: true });
  assert.ok(objeto.length < 64 * 1024, 'objeto pequeno');
  assert.throws(() => cripto.decifrar(objeto, CHAVE_PRIVADA, 'horario/manifestos/x.agbk', { maxDescomprimido: 1024 * 1024 }), { codigo: 'descompressao_falhou' });
  assert.equal(cripto.decifrar(objeto, CHAVE_PRIVADA, 'horario/manifestos/x.agbk').length, enorme.length);
  assert.ok(zlib); // gzip nativo, sem dependência
});
