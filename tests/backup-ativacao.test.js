'use strict';
/**
 * Bloco 2 — preparação da ativação do backup: alerta imediato de
 * configuração inválida, situação para o monitoramento (Super Admin) e
 * pré-verificação das variáveis. Só dados e chaves fictícios; sem rede externa.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const { configurarBackup } = require('../src/services/backup');
const { PAR, ED_KEYID, ED_PEM, ambiente, assinarFicticia, ate } = require('./apoio/backup-ficticio');

const RAIZ = path.join(__dirname, '..');
const INDICE = crypto.randomBytes(32).toString('hex');
const SEGREDO = 'segredo-ficticio-' + crypto.randomBytes(8).toString('hex');

test('configuração inválida com BACKUP_ATIVO=true: alerta no heartbeat (/fail), e-mail e log, só com o código', async () => {
  const chamadas = [], emails = [], logs = [];
  const fetchOriginal = global.fetch, erroOriginal = console.error;
  global.fetch = async (url, op) => { chamadas.push({ url, corpo: String(op.body) }); return { ok: true }; };
  console.error = () => {};
  try {
    const b = configurarBackup({
      db: {}, storageBase: path.join(os.tmpdir(), 'x'),
      env: { BACKUP_ATIVO: 'true', BACKUP_DESTINO: 's3', BACKUP_S3_SEGREDO: SEGREDO, BACKUP_CHAVE_INDICE: INDICE,
        BACKUP_HEARTBEAT_URL: 'https://hc.invalid/ping/abc/', BACKUP_EMAIL_ALERTA: 'ops@teste.invalid' },
      log: async (tipo, msg) => { logs.push([tipo, msg]); },
      enviarEmail: async (dest, assunto, texto) => { emails.push({ dest, assunto, texto }); }
    });
    assert.equal(b.ativo, false);
    assert.equal(b.erroConfiguracao, 'BACKUP_S3_ENDPOINT_ausente');
    assert.deepEqual(b.status(), { ativo: false, erroConfiguracao: 'BACKUP_S3_ENDPOINT_ausente' });
    await ate(() => chamadas.length === 1 && emails.length === 1 && logs.length === 1);
    assert.equal(chamadas[0].url, 'https://hc.invalid/ping/abc/fail');
    assert.equal(emails[0].dest, 'ops@teste.invalid');
    for (const texto of [chamadas[0].corpo, emails[0].texto, logs[0][1]]) {
      assert.match(texto, /BACKUP_S3_ENDPOINT_ausente/);
      assert.ok(!texto.includes(SEGREDO) && !texto.includes(INDICE), 'nenhum segredo no alerta');
    }
    // Desligado de propósito (sem BACKUP_ATIVO): nenhum alerta.
    chamadas.length = 0;
    configurarBackup({ db: {}, storageBase: os.tmpdir(), env: { BACKUP_HEARTBEAT_URL: 'https://hc.invalid/x' } });
    await new Promise(r => setTimeout(r, 50));
    assert.equal(chamadas.length, 0);
    // Heartbeat inválido e falha de envio não derrubam nada.
    global.fetch = async () => { throw new Error('rede'); };
    const b2 = configurarBackup({ db: {}, storageBase: os.tmpdir(), env: { BACKUP_ATIVO: 'true', BACKUP_HEARTBEAT_URL: 'https://hc.invalid/y' } });
    assert.equal(b2.ativo, false);
    await new Promise(r => setTimeout(r, 50));
  } finally { global.fetch = fetchOriginal; console.error = erroOriginal; }
});

test('status do backup ativo: antes e depois do primeiro backup, sem chaves de objeto nem caminhos', async (t) => {
  const amb = ambiente(t);
  await assinarFicticia(amb, 'STA000001', { assinadoEm: '2026-10-01T12:00:00.000Z' });
  const log = console.log; console.log = () => {};
  t.after(() => { console.log = log; });
  const b = configurarBackup({
    db: amb.db, storageBase: amb.STORAGE,
    env: { BACKUP_ATIVO: 'true', BACKUP_DESTINO: 'sistema_arquivos', BACKUP_DESTINO_DIR: amb.DESTINO,
      BACKUP_CHAVE_PUBLICA: PAR.chavePublicaPem.replace(/\n/g, '\\n'), BACKUP_CHAVE_INDICE: INDICE },
    confianca: () => ({ chavesDossie: [{ keyId: ED_KEYID, pem: ED_PEM, origem: 'atual' }], tsaRaizesPem: null })
  });
  assert.equal(b.ativo, true);
  const antes = b.status();
  assert.equal(antes.ultimoSucessoEm, null);
  assert.equal(antes.ultimaExecucao, null);
  assert.equal(antes.intervaloMin, 60);
  const r = await b.orquestrador.executar();
  assert.equal(r.situacao, 'integro', JSON.stringify(r));
  const s = b.status();
  assert.equal(s.ativo, true);
  assert.equal(s.destino, 'sistema_arquivos');
  assert.ok(Date.parse(s.ultimoSucessoEm) > 0);
  assert.equal(s.situacaoUltimoSucesso, 'integro');
  assert.equal(s.ultimaExecucao.situacao, 'integro');
  assert.equal(s.falhasSeguidas, 0);
  assert.ok(s.ultimaExecucao.estatisticas.arquivos > 0);
  const json = JSON.stringify(s);
  assert.ok(!json.includes('.agbk') && !json.includes(amb.tmp) && !json.includes(INDICE), 'só códigos, contagens e datas');
  assert.equal(await b.encerrar(5000), true);
});

test('pré-verificação: produção exige s3, GOVERNANCE e releitura; nunca imprime segredos', () => {
  const rodar = (extra) => spawnSync(process.execPath, ['scripts/backup/verificar-config.js'], {
    cwd: RAIZ, encoding: 'utf8', env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...extra }
  });
  const completo = {
    BACKUP_DESTINO: 's3', BACKUP_CHAVE_PUBLICA: PAR.chavePublicaPem.replace(/\n/g, '\\n'), BACKUP_CHAVE_INDICE: INDICE,
    BACKUP_S3_ENDPOINT: 'https://s3.us-east-005.backblazeb2.com', BACKUP_S3_REGIAO: 'us-east-005', BACKUP_S3_BUCKET: 'bucket-ficticio',
    BACKUP_S3_CHAVE_ID: 'id-ficticio-123', BACKUP_S3_SEGREDO: SEGREDO, BACKUP_S3_OBJECT_LOCK: 'GOVERNANCE',
    BACKUP_S3_VERIFICAR_RETENCAO: 'true', BACKUP_HEARTBEAT_URL: 'https://hc.invalid/p', BACKUP_EMAIL_ALERTA: 'ops@teste.invalid',
    BREVO_API_KEY: 'brevo-ficticia', BREVO_SENDER: 'remetente@teste.invalid'
  };
  const ok = rodar(completo);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /PRONTO/);
  assert.match(ok.stdout, /MENSAL\s+365 \(padrão\)/);
  assert.match(ok.stdout, /Object Lock: GOVERNANCE; releitura da trava: sim/);
  for (const segredo of [SEGREDO, INDICE, 'id-ficticio-123', 'brevo-ficticia']) assert.ok(!ok.stdout.includes(segredo) && !ok.stderr.includes(segredo));

  const semReleitura = rodar({ ...completo, BACKUP_S3_VERIFICAR_RETENCAO: 'false' });
  assert.equal(semReleitura.status, 1);
  assert.match(semReleitura.stdout, /verificacao_de_retencao_obrigatoria_em_producao/);
  const semLock = rodar({ ...completo, BACKUP_S3_OBJECT_LOCK: 'DESLIGADO' });
  assert.equal(semLock.status, 1);
  assert.match(semLock.stdout, /object_lock_obrigatorio_em_producao/);
  const http = rodar({ ...completo, BACKUP_S3_ENDPOINT: 'http://s3.inseguro.invalid' });
  assert.equal(http.status, 1);
  assert.match(http.stdout, /BACKUP_S3_ENDPOINT_invalido/);
  const mensal5 = rodar({ ...completo, BACKUP_S3_LOCK_DIAS_MENSAL: '1826' });
  assert.equal(mensal5.status, 0);
  assert.match(mensal5.stdout, /MENSAL\s+1826 \(variável\)\s+≠ política aprovada/);
});

test('pré-verificação --testar-conexao (simulador S3): HEAD 404, listagem e leitura de retenção; sem gravar nada', async (t) => {
  const { criarSimuladorS3 } = require('./apoio/simulador-s3');
  const { criarDestinoS3 } = require('../src/services/backup/BackupDestinoS3');
  const sim = await criarSimuladorS3({ chaves: { 'chave-teste-id': 'ok', 'chave-sem-ret': 'sem-leitura-retencao', 'chave-segredo-errado': 'assinatura' } }).iniciar();
  t.after(() => sim.parar());
  const base = {
    NODE_ENV: 'test', BACKUP_PREFLIGHT_SIMULADOR: 'true',
    BACKUP_DESTINO: 's3', BACKUP_CHAVE_PUBLICA: PAR.chavePublicaPem.replace(/\n/g, '\\n'), BACKUP_CHAVE_INDICE: INDICE,
    BACKUP_S3_ENDPOINT: sim.url, BACKUP_S3_REGIAO: 'us-west-004', BACKUP_S3_BUCKET: sim.bucket,
    BACKUP_S3_CHAVE_ID: 'chave-teste-id', BACKUP_S3_SEGREDO: SEGREDO, BACKUP_S3_OBJECT_LOCK: 'GOVERNANCE', BACKUP_S3_VERIFICAR_RETENCAO: 'true'
  };
  const rodar = (extra) => new Promise((ok) => {
    const f = spawn(process.execPath, ['scripts/backup/verificar-config.js', '--testar-conexao'], { cwd: RAIZ, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...base, ...extra } });
    let out = ''; f.stdout.on('data', d => { out += d; }); f.stderr.on('data', d => { out += d; });
    f.on('exit', (status) => ok({ status, out }));
  });
  // Bucket vazio: conexão ok, sem objeto para provar a leitura de retenção (aviso).
  const vazio = await rodar({});
  assert.equal(vazio.status, 0, vazio.out);
  assert.match(vazio.out, /404 como esperado/);
  assert.match(vazio.out, /nenhum objeto no bucket para provar readFileRetentions/);
  // Com um objeto travado (manifesto mensal fictício): leitura de retenção comprovada.
  await criarDestinoS3({ endpoint: sim.url, regiao: 'us-west-004', bucket: sim.bucket, chaveId: 'chave-teste-id', segredo: 'x', objectLock: 'GOVERNANCE' })
    .colocar('mensal/manifestos/2026-12-01_ficticio.agbk', Buffer.from('ficticio'));
  const objetosAntes = sim.objetos.size, putsAntes = sim.registro.requisicoes.filter(q => q.metodo !== 'GET' && q.metodo !== 'HEAD').length;
  const comObjeto = await rodar({});
  assert.equal(comObjeto.status, 0, comObjeto.out);
  assert.match(comObjeto.out, /leitura de retenção ok \(modo GOVERNANCE\)/);
  // Chave sem readFileRetentions e segredo errado: recusados.
  const semRet = await rodar({ BACKUP_S3_CHAVE_ID: 'chave-sem-ret' });
  assert.equal(semRet.status, 1);
  assert.match(semRet.out, /chave_sem_readFileRetentions/);
  const errado = await rodar({ BACKUP_S3_CHAVE_ID: 'chave-segredo-errado' });
  assert.equal(errado.status, 1);
  assert.match(errado.out, /conexao_/);
  // Somente leitura: nada gravado, nada apagado.
  assert.equal(sim.objetos.size, objetosAntes);
  assert.equal(sim.registro.requisicoes.filter(q => q.metodo !== 'GET' && q.metodo !== 'HEAD').length, putsAntes);
  assert.equal(sim.registro.exclusoes, 0);
  for (const r of [vazio, comObjeto, semRet, errado]) assert.ok(!r.out.includes(SEGREDO) && !r.out.includes(INDICE));
});

test('rota /api/admin/backup/status: só Super Admin; desligado por padrão', { timeout: 90000 }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agemob-backup-status-'));
  const porta = 20000 + Math.floor(Math.random() * 20000);
  const filho = spawn(process.execPath, ['server.js'], { cwd: RAIZ, env: {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, NODE_ENV: 'development', PORT: String(porta),
    DATA_DIR: path.join(tmp, 'data'), STORAGE_DIR: path.join(tmp, 'storage'), BASE_URL: `http://127.0.0.1:${porta}`,
    JWT_SECRET: 'jwt-teste-' + crypto.randomBytes(8).toString('hex'), SUPER_ADMIN_PASS: 'Sup3r-teste-123',
    BREVO_API_KEY: '', BREVO_SENDER: '', INFINITEPAY_DESATIVADO: 'true',
    DOSSIE_SIGNING_PRIVATE_KEY: crypto.generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }) } });
  t.after(() => { filho.kill(); try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} });
  await new Promise((ok, falha) => {
    let saida = '';
    const tempo = setTimeout(() => falha(new Error('servidor não subiu: ' + saida)), 60000);
    filho.stdout.on('data', d => { saida += d; if (saida.includes('rodando')) { clearTimeout(tempo); ok(); } });
    filho.stderr.on('data', d => { saida += d; });
    filho.on('exit', () => falha(new Error('servidor encerrou: ' + saida)));
  });
  let ip = 1;
  const api = async (metodo, url, corpo, token) => {
    const headers = { 'x-forwarded-for': `10.80.0.${ip++ % 250 + 1}` };
    if (corpo !== undefined) headers['content-type'] = 'application/json';
    if (token) headers.authorization = 'Bearer ' + token;
    const r = await fetch(`http://127.0.0.1:${porta}${url}`, { method: metodo, headers, body: corpo === undefined ? undefined : JSON.stringify(corpo) });
    let j = null; try { j = await r.json(); } catch {}
    return { status: r.status, j };
  };
  assert.equal((await api('GET', '/api/admin/backup/status')).status, 401);
  const cad = await api('POST', '/api/cadastro', { tipoCliente: 'imobiliaria', nome: 'Imob Status', cnpj: '33.333.333/0001-33', creci: 'J-3', responsavel: 'R', email: 'st@teste.invalid', senha: 'senha123', telefone: '48999999999' });
  assert.equal((await api('GET', '/api/admin/backup/status', undefined, cad.j.token)).status, 403);
  const sa = (await api('POST', '/api/auth/login', { email: 'admin@agemob.com.br', senha: 'Sup3r-teste-123' })).j.token;
  const r = await api('GET', '/api/admin/backup/status', undefined, sa);
  assert.equal(r.status, 200);
  assert.deepEqual(r.j, { ativo: false, erroConfiguracao: null });
});
