'use strict';

/**
 * Backup (Etapa 4B) — ponta a ponta com o server.js real, em pastas
 * temporárias e dados fictícios:
 *   1. gera as chaves do backup pelo script (senha via stdin);
 *   2. sobe o servidor com backup ATIVO (destino local simulado, intervalo
 *      curto) e assina autorizações reais enquanto os backups rodam;
 *   3. restaura pelo script para uma pasta nova;
 *   4. sobe o servidor sobre os dados restaurados e confere, pela validação
 *      pública, PDF oficial e Dossiê (hashes + assinatura Ed25519);
 *   5. troca a chave do Dossiê: com as chaves públicas históricas do pacote
 *      de confiança os Dossiês antigos seguem válidos; sem elas, não.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');

const RAIZ = path.join(__dirname, '..');
const SENHA = 'senha-ficticia-ponta-a-ponta-789';
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const esperar = (ms) => new Promise(r => setTimeout(r, ms));

const CRC = (() => { const t = []; for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t.push(c >>> 0); } return t; })();
const crc32 = (b) => { let c = 0xFFFFFFFF; for (const x of b) c = CRC[(c ^ x) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; };
function png(w, h, pintado) {
  const bloco = (tipo, dados) => { const len = Buffer.alloc(4); len.writeUInt32BE(dados.length); const td = Buffer.concat([Buffer.from(tipo), dados]); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td)); return Buffer.concat([len, td, crc]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const linhas = []; for (let y = 0; y < h; y++) { const l = Buffer.alloc(1 + w * 3); for (let x = 0; x < w; x++) { const v = pintado(x, y) ? 20 : 250; l[1 + x * 3] = v; l[2 + x * 3] = v; l[3 + x * 3] = v; } linhas.push(l); }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), bloco('IHDR', ihdr), bloco('IDAT', zlib.deflateSync(Buffer.concat(linhas))), bloco('IEND', Buffer.alloc(0))]);
}
const dataUrl = (mime, b) => `data:${mime};base64,${b.toString('base64')}`;
const ASSINATURA = png(301, 91, (x, y) => Math.abs(y - (45 + 30 * Math.sin(x / 20))) < 2.5);
const SELFIE = png(120, 160, (x, y) => (x - 60) ** 2 + (y - 70) ** 2 < 1600);
const LOGO = png(37, 23, (x) => x < 12);

const chaveEd = () => crypto.generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' });

async function subirServidor(t, { DATA, STORAGE, extra = {} }) {
  const porta = 20000 + Math.floor(Math.random() * 20000);
  let saida = '';
  const filho = spawn(process.execPath, ['server.js'], { cwd: RAIZ, env: {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, NODE_ENV: 'development', PORT: String(porta),
    DATA_DIR: DATA, STORAGE_DIR: STORAGE, BASE_URL: 'https://homolog.agemob.invalid', JWT_SECRET: 'jwt-teste-backup',
    SUPER_ADMIN_PASS: 'Sup3r-ficticio-backup', BREVO_API_KEY: '', BREVO_SENDER: '',
    INFINITEPAY_API_KEY: 'inchk_teste', INFINITEPAY_HANDLE: 'agemob-teste', ...extra } });
  let encerrado = false;
  filho.once('exit', () => { encerrado = true; });
  const parar = () => new Promise(r => { if (encerrado) return r(); filho.once('exit', r); filho.kill(); });
  t.after(parar);
  await new Promise((ok, falha) => {
    const tempo = setTimeout(() => falha(new Error('servidor não subiu: ' + saida)), 60000);
    filho.stdout.on('data', d => { saida += d; if (saida.includes('rodando')) { clearTimeout(tempo); ok(); } });
    filho.stderr.on('data', d => { saida += d; });
    filho.on('exit', () => falha(new Error('servidor encerrou: ' + saida)));
  });
  let ip = 1;
  const api = async (metodo, url, corpo, token, cab = {}) => {
    const headers = { 'x-forwarded-for': `10.30.0.${ip++ % 250 + 1}`, ...cab };
    if (corpo !== undefined) headers['content-type'] = 'application/json';
    if (token) headers.authorization = 'Bearer ' + token;
    const r = await fetch(`http://127.0.0.1:${porta}${url}`, { method: metodo, headers, body: corpo === undefined ? undefined : JSON.stringify(corpo) });
    const buf = Buffer.from(await r.arrayBuffer()); let j = null; try { j = JSON.parse(buf.toString('utf8')); } catch {}
    return { status: r.status, j, buf };
  };
  return { api, parar, saida: () => saida };
}

function manifestosHorarios(dirDestino) {
  const d = path.join(dirDestino, 'horario', 'manifestos');
  return fs.existsSync(d) ? fs.readdirSync(d).filter(f => f.endsWith('.agbk')) : [];
}

test('ponta a ponta: assinaturas com backup ativo → restauração → PDF e Dossiê válidos no servidor restaurado', { timeout: 240000 }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agemob-backup-e2e-'));
  t.after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} });
  const DATA = path.join(tmp, 'data'), STORAGE = path.join(tmp, 'storage');
  const DESTINO = path.join(tmp, 'destino-simulado'), CHAVES = path.join(tmp, 'chaves'), ALVO = path.join(tmp, 'restaurado');

  // 1. chaves do backup pelo script (senha via stdin, nunca por argumento)
  const g = spawnSync(process.execPath, ['scripts/backup/gerar-chaves.js', '--saida', CHAVES], { cwd: RAIZ, input: SENHA + '\n', encoding: 'utf8' });
  assert.equal(g.status, 0, g.stderr);
  assert.ok(!g.stdout.includes(SENHA) && !g.stdout.includes('PRIVATE KEY'), 'nada sensível impresso');
  assert.match(fs.readFileSync(path.join(CHAVES, 'backup-chave-privada.pem'), 'utf8'), /BEGIN ENCRYPTED PRIVATE KEY/);

  // 2. servidor com backup ativo; assinaturas enquanto os backups rodam
  const K1 = chaveEd();
  const a = await subirServidor(t, { DATA, STORAGE, extra: {
    DOSSIE_SIGNING_PRIVATE_KEY: K1,
    BACKUP_ATIVO: 'true', BACKUP_DESTINO: 'sistema_arquivos', BACKUP_DESTINO_DIR: DESTINO,
    BACKUP_CHAVE_PUBLICA: fs.readFileSync(path.join(CHAVES, 'backup-chave-publica.pem'), 'utf8'),
    BACKUP_CHAVE_INDICE: fs.readFileSync(path.join(CHAVES, 'backup-chave-indice.txt'), 'utf8').trim(),
    BACKUP_INTERVALO_TESTE_MS: '700'
  } });
  for (let i = 0; i < 50 && !/\[backup\] ativo/.test(a.saida()); i++) await esperar(50);
  assert.match(a.saida(), /\[backup\] ativo/);
  await a.api('POST', '/api/cadastro', { tipoCliente: 'imobiliaria', nome: 'Imobiliária Ficta Ltda.', cnpj: '11.111.111/0001-11', creci: 'J-111', responsavel: 'Rita Ficta', email: 'imob@teste.invalid', senha: 'senha123', telefone: '48999999999' });
  const tok = (await a.api('POST', '/api/auth/login', { email: 'imob@teste.invalid', senha: 'senha123' })).j.token;
  assert.ok(tok, 'login');
  assert.equal((await a.api('PUT', '/api/minha-identidade/logo', { arquivo: dataUrl('image/png', LOGO) }, tok)).status, 200);

  // O teste gratuito permite 1 autorização por conta: 2ª conta = corretor autônomo.
  await a.api('POST', '/api/cadastro', { tipoCliente: 'corretor', nome: 'Corretor Ficto', cpf: '529.982.247-25', creci: 'F-333', responsavel: 'Corretor Ficto', email: 'corr@teste.invalid', senha: 'senha123', telefone: '48999999998' });
  const tokCorr = (await a.api('POST', '/api/auth/login', { email: 'corr@teste.invalid', senha: 'senha123' })).j.token;
  assert.ok(tokCorr, 'login do corretor');
  const codigos = [];
  for (const [i, tokConta] of [tok, tokCorr].entries()) {
    const criada = await a.api('POST', '/api/autorizacoes', {}, tokConta);
    const codigo = criada.j && criada.j.codigo;
    assert.ok(codigo, 'autorização criada: ' + JSON.stringify(criada.j));
    const r = await a.api('POST', '/api/autorizacoes/assinar', {
      codigo, tipo: 'exclusiva',
      proprietario: { nome: 'Pessoa Ficta de Teste', cpf: '000.000.001-91', email: 'ficta@teste.invalid', zap: '(48) 90000-0000', end: 'Rua A', num: '1', bairro: 'B', cidade: 'C' },
      imovel: { tipo: 'Casa', end: 'Rua Imóvel', num: String(i + 2), bairro: 'D', cidade: 'E', valor: 500000 + i },
      otp: [], facial: null, liveness: null, uploads: [],
      assinatura: dataUrl('image/png', ASSINATURA), selfie: dataUrl('image/png', SELFIE), documentos: [], assinantes: [], eventos: []
    }, null, { 'user-agent': 'Mozilla/5.0 (teste ficticio)' });
    assert.equal(r.status, 200, 'assinatura aceita com backup ativo: ' + JSON.stringify(r.j));
    assert.equal((await a.api('GET', `/api/validar/${codigo}`)).j.valido, true);
    codigos.push(codigo);
  }
  const pdfsOriginais = Object.fromEntries(codigos.map(c => [c, sha(fs.readFileSync(path.join(STORAGE, 'assinados', `${c}.pdf`)))]));

  // Espera duas execuções completas DEPOIS da última assinatura.
  const antes = manifestosHorarios(DESTINO).length;
  const limite = Date.now() + 30000;
  while (manifestosHorarios(DESTINO).length < antes + 2) { if (Date.now() > limite) throw new Error('backups não concluíram: ' + a.saida()); await esperar(100); }
  assert.ok(!/Backup FALHOU/.test(a.saida()), 'nenhuma falha de backup: ' + a.saida());
  assert.match(a.saida(), /\[backup\] Backup integro/);
  await a.parar();

  // 3. restauração pelo script
  const rest = spawnSync(process.execPath, ['scripts/backup/restaurar.js', '--origem', DESTINO,
    '--chave-privada', path.join(CHAVES, 'backup-chave-privada.pem'), '--chave-indice', path.join(CHAVES, 'backup-chave-indice.txt'),
    '--alvo', ALVO], { cwd: RAIZ, input: SENHA + '\n', encoding: 'utf8' });
  assert.equal(rest.status, 0, rest.stderr + rest.stdout);
  const resumo = JSON.parse(rest.stdout);
  assert.equal(resumo.verificacaoOk, true);
  assert.equal(resumo.situacaoNoBackup, 'integro');
  assert.ok(!rest.stdout.includes(SENHA) && !rest.stderr.includes(SENHA));
  // Senha errada: recusada sem restaurar nada.
  const errada = spawnSync(process.execPath, ['scripts/backup/restaurar.js', '--origem', DESTINO,
    '--chave-privada', path.join(CHAVES, 'backup-chave-privada.pem'), '--chave-indice', path.join(CHAVES, 'backup-chave-indice.txt'),
    '--alvo', path.join(tmp, 'outro')], { cwd: RAIZ, input: 'senha-errada\n', encoding: 'utf8' });
  assert.equal(errada.status, 1); assert.match(errada.stderr, /senha_ou_chave_privada_invalida/);
  assert.ok(!fs.existsSync(path.join(tmp, 'outro')));

  const DATA_R = path.join(ALVO, 'data'), STORAGE_R = path.join(ALVO, 'storage');
  for (const c of codigos) assert.equal(sha(fs.readFileSync(path.join(STORAGE_R, 'assinados', `${c}.pdf`))), pdfsOriginais[c], 'PDF restaurado idêntico');

  // 4. servidor sobre os dados restaurados, mesma chave do Dossiê
  const b = await subirServidor(t, { DATA: DATA_R, STORAGE: STORAGE_R, extra: { DOSSIE_SIGNING_PRIVATE_KEY: K1 } });
  assert.ok((await b.api('POST', '/api/auth/login', { email: 'imob@teste.invalid', senha: 'senha123' })).j.token, 'conta restaurada faz login');
  for (const c of codigos) {
    const v = await b.api('GET', `/api/validar/${c}`);
    assert.equal(v.j.valido, true, `Dossiê ${c} íntegro após restauração: ${JSON.stringify(v.j.verificacao)}`);
    const pdf = await b.api('GET', `/api/autorizacoes/${c}/pdf`);
    assert.equal(pdf.status, 200); assert.equal(sha(pdf.buf), pdfsOriginais[c]);
  }
  await b.parar();

  // 5. chave do Dossiê trocada: com as chaves públicas históricas restauradas, válido
  const historicas = fs.readFileSync(path.join(ALVO, 'confianca', 'dossie-chaves-publicas.pem'), 'utf8');
  const c1 = await subirServidor(t, { DATA: DATA_R, STORAGE: STORAGE_R, extra: { DOSSIE_SIGNING_PRIVATE_KEY: chaveEd(), DOSSIE_TRUSTED_PUBLIC_KEYS: historicas } });
  assert.equal((await c1.api('GET', `/api/validar/${codigos[0]}`)).j.valido, true, 'Dossiê antigo válido com a chave histórica');
  await c1.parar();
  // …e sem elas, o Dossiê antigo deixa de ser verificável (por isso o pacote de confiança existe).
  const c2 = await subirServidor(t, { DATA: DATA_R, STORAGE: STORAGE_R, extra: { DOSSIE_SIGNING_PRIVATE_KEY: chaveEd() } });
  const sem = await c2.api('GET', `/api/validar/${codigos[0]}`);
  assert.equal(sem.j.valido, false);
  await c2.parar();
});
