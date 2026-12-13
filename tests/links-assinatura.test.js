'use strict';
/**
 * Bloco 1 — links do proprietário e rota de assinatura, de ponta a ponta:
 * criação de link (vazio e assistido) por admin e corretor, acesso público do
 * proprietário, recusas da rota de assinatura (inexistente, tipo inválido,
 * cancelada, inserida manualmente, outro tenant), assinatura simultânea do
 * mesmo link e validação pública. server.js real com DATA_DIR/STORAGE_DIR
 * temporários; dados 100% fictícios; e-mail e pagamento desligados.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { spawn } = require('child_process');

const RAIZ = path.join(__dirname, '..');
const BASE = 'https://homolog.agemob.invalid';

// PNG mínimo válido (assinatura manuscrita fictícia).
const CRC = (() => { const t = []; for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t.push(c >>> 0); } return t; })();
const crc32 = (b) => { let c = 0xFFFFFFFF; for (const x of b) c = CRC[(c ^ x) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; };
function png(w, h) {
  const chunk = (tipo, dados) => { const t = Buffer.from(tipo); const len = Buffer.alloc(4); len.writeUInt32BE(dados.length); const c = Buffer.alloc(4); c.writeUInt32BE(crc32(Buffer.concat([t, dados]))); return Buffer.concat([len, t, dados, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const linhas = []; for (let y = 0; y < h; y++) { const l = Buffer.alloc(1 + w * 3, 255); l[0] = 0; for (let x = 0; x < w; x++) if (Math.abs(y - (h / 2 + 20 * Math.sin(x / 15))) < 2.5) l[1 + x * 3] = 10; linhas.push(l); }
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(Buffer.concat(linhas))), chunk('IEND', Buffer.alloc(0))]);
}
const ASSINATURA = 'data:image/png;base64,' + png(300, 90).toString('base64');

async function subir(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agemob-links-test-'));
  const DATA = path.join(tmp, 'data'), STORAGE = path.join(tmp, 'storage');
  fs.mkdirSync(DATA, { recursive: true });
  const porta = 20000 + Math.floor(Math.random() * 20000);
  const filho = spawn(process.execPath, ['server.js'], { cwd: RAIZ, env: {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, NODE_ENV: 'development', PORT: String(porta),
    DATA_DIR: DATA, STORAGE_DIR: STORAGE, BASE_URL: BASE,
    JWT_SECRET: 'jwt-teste-' + crypto.randomBytes(8).toString('hex'), SUPER_ADMIN_PASS: 'Sup3r-teste-123',
    BREVO_API_KEY: '', BREVO_SENDER: '', INFINITEPAY_DESATIVADO: 'true',
    DOSSIE_SIGNING_PRIVATE_KEY: crypto.generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }) } });
  let saida = '';
  t.after(() => { filho.kill(); try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} });
  await new Promise((ok, falha) => {
    const tempo = setTimeout(() => falha(new Error('servidor não subiu: ' + saida)), 60000);
    filho.stdout.on('data', d => { saida += d; if (saida.includes('rodando')) { clearTimeout(tempo); ok(); } });
    filho.stderr.on('data', d => { saida += d; });
    filho.on('exit', () => falha(new Error('servidor encerrou: ' + saida)));
  });
  let ip = 1;
  const api = async (metodo, url, corpo, token) => {
    const headers = { 'x-forwarded-for': `10.70.${Math.floor(ip / 250) % 250}.${ip++ % 250 + 1}` };
    if (corpo !== undefined) headers['content-type'] = 'application/json';
    if (token) headers.authorization = 'Bearer ' + token;
    const r = await fetch(`http://127.0.0.1:${porta}${url}`, { method: metodo, headers, body: corpo === undefined ? undefined : JSON.stringify(corpo) });
    const texto = await r.text(); let j = null; try { j = JSON.parse(texto); } catch {}
    return { status: r.status, j, texto };
  };
  const ler = (nome) => { const u = {}; try { for (const l of fs.readFileSync(path.join(DATA, nome + '.db'), 'utf8').split('\n').filter(Boolean)) { const d = JSON.parse(l); if (d.$$indexCreated) continue; if (d.$$deleted) delete u[d._id]; else u[d._id] = d; } } catch {} return Object.values(u); };
  return { api, ler, STORAGE };
}

const corpoAssinatura = (codigo) => ({
  codigo, tipo: 'simples',
  proprietario: { nome: 'Pessoa Ficta', cpf: '000.000.001-91', email: 'ficta@teste.invalid', zap: '(48) 90000-0000' },
  imovel: { tipo: 'Casa', end: 'Rua Ficta', num: '1', bairro: 'B', cidade: 'C', valor: 500000 },
  otp: [], facial: null, liveness: null, uploads: [],
  assinatura: ASSINATURA, selfie: null, documentos: [], assinantes: [], eventos: []
});

test('links do proprietário e rota de assinatura: criação, acesso, recusas, concorrência e validação', { timeout: 180000 }, async (t) => {
  const { api, ler, STORAGE } = await subir(t);

  // Conta de imobiliária com plano ativo (via Super Admin, como no painel) para
  // não esbarrar na autorização única do trial; e um segundo tenant isolado.
  const sa = (await api('POST', '/api/auth/login', { email: 'admin@agemob.com.br', senha: 'Sup3r-teste-123' })).j?.token
    || (await api('POST', '/api/auth/login', { email: process.env.SUPER_ADMIN_EMAIL || 'admin@agemob.com.br', senha: 'Sup3r-teste-123' })).j?.token;
  assert.ok(sa, 'login do Super Admin');
  const planos = (await api('GET', '/api/admin/planos', undefined, sa)).j;
  const pro = planos.find(p => p.slug === 'pro');
  const criarCliente = async (sufixo, cnpj) => {
    const r = await api('POST', '/api/admin/imobiliarias', { tipoCliente: 'imobiliaria', nome: 'Imob ' + sufixo, cnpj, creci: 'J-' + sufixo, email: `imob${sufixo}@teste.invalid`, adminEmail: `adm${sufixo}@teste.invalid`, adminSenha: 'senha123', planoId: pro._id, status: 'ativo' }, sa);
    assert.equal(r.status, 200, JSON.stringify(r.j));
    // Mesmo passo do painel do Super Admin (status administrativo → contrato ativo).
    assert.equal((await api('POST', `/api/admin/subscriptions/${r.j.imobiliaria._id}/iniciar`, { planoId: pro._id, status: 'ativo' }, sa)).status, 200);
    const login = await api('POST', '/api/auth/login', { email: `adm${sufixo}@teste.invalid`, senha: 'senha123' });
    assert.equal(login.status, 200);
    return { token: login.j.token, id: r.j.imobiliaria._id };
  };
  const A = await criarCliente('A01', '11.111.111/0001-11');
  const B = await criarCliente('B02', '22.222.222/0001-22');
  const cor = await api('POST', '/api/corretores', { nome: 'Corretor Ficto', email: 'cor@teste.invalid', senha: 'senha123' }, A.token);
  assert.equal(cor.status, 200, JSON.stringify(cor.j));
  const tokCor = (await api('POST', '/api/auth/login', { email: 'cor@teste.invalid', senha: 'senha123' })).j.token;

  let vazio, assistido, doCorretor;
  await t.test('link vazio, assistido e do corretor usam a BASE_URL oficial e ficam no tenant', async () => {
    vazio = (await api('POST', '/api/autorizacoes', undefined, A.token)).j;
    assert.match(vazio.codigo, /^[A-Z0-9]{6,12}$/);
    assert.equal(vazio.linkPublico, `${BASE}/autorizacao/${vazio.codigo}`);
    const r = await api('POST', '/api/autorizacoes/rascunho', { proprietario: { nome: 'Dono Ficto', cpf: '000.000.002-72', email: 'dono@teste.invalid', zap: '48 9', segredo: 'nao-sai' }, imovel: { end: 'Rua X', cidade: 'C', interno: 'nao-sai' } }, A.token);
    assert.equal(r.status, 200, JSON.stringify(r.j));
    assistido = r.j;
    assert.equal(assistido.linkPublico, `${BASE}/autorizacao/${assistido.codigo}`);
    const c = await api('POST', '/api/autorizacoes', undefined, tokCor);
    assert.equal(c.status, 200);
    doCorretor = c.j;
    for (const cod of [vazio.codigo, assistido.codigo, doCorretor.codigo]) {
      const reg = ler('autorizacoes').find(a => a.codigo === cod);
      assert.equal(reg.imobiliariaId, A.id);
      assert.equal(reg.status, 'rascunho');
    }
    const lista = (await api('GET', '/api/autorizacoes', undefined, B.token)).j;
    assert.equal(lista.length, 0, 'outro tenant não enxerga os links');
  });

  await t.test('proprietário abre o link: página servida, pré-preenchimento só com campos permitidos', async () => {
    const pag = await api('GET', `/autorizacao/${assistido.codigo}`);
    assert.equal(pag.status, 200);
    assert.ok(pag.texto.includes('mostrarLinkIndisponivel'), 'página do proprietário');
    const d = (await api('GET', `/api/autorizacoes/codigo/${assistido.codigo}`)).j;
    assert.equal(d.preenchidoPorCorretor, true);
    assert.equal(d.proprietario.nome, 'Dono Ficto');
    assert.equal(d.proprietario.segredo, undefined);
    assert.equal(d.imovel.interno, undefined);
    assert.equal(d.imobiliaria.nome, 'Imob A01');
    assert.equal((await api('GET', `/api/autorizacoes/codigo/${vazio.codigo}`)).j.preenchidoPorCorretor, false);
    assert.equal((await api('GET', '/api/autorizacoes/codigo/NAOEXISTE9')).j, null);
  });

  await t.test('rota de assinatura recusa código inexistente, tipo inválido, cancelada e manual', async () => {
    assert.equal((await api('POST', '/api/autorizacoes/assinar', corpoAssinatura('NAOEXISTE9'))).status, 404);
    assert.equal((await api('POST', '/api/autorizacoes/assinar', { ...corpoAssinatura('x'), codigo: { $ne: null } })).status, 422);
    assert.equal((await api('POST', '/api/autorizacoes/assinar', { ...corpoAssinatura(vazio.codigo), proprietario: {} })).status, 422);
    // Outro tenant não cancela; o dono cancela; cancelada não é assinável.
    assert.equal((await api('POST', `/api/autorizacoes/${doCorretor._id}/cancelar`, undefined, B.token)).status, 404);
    assert.equal((await api('POST', `/api/autorizacoes/${doCorretor._id}/cancelar`, undefined, A.token)).status, 200);
    assert.equal((await api('POST', '/api/autorizacoes/assinar', corpoAssinatura(doCorretor.codigo))).status, 409);
    assert.equal((await api('GET', `/api/autorizacoes/codigo/${doCorretor.codigo}`)).j, null, 'cancelada não pré-preenche');
    const man = await api('POST', '/api/autorizacoes/manual', { proprietario: { nome: 'Manual' }, imovel: { end: 'Rua M' }, tipo: 'simples' }, A.token);
    assert.equal(man.status, 200);
    assert.equal((await api('POST', '/api/autorizacoes/assinar', corpoAssinatura(man.j.codigo))).status, 409);
    assert.equal(fs.existsSync(path.join(STORAGE, 'assinados', `${doCorretor.codigo}.pdf`)), false);
  });

  await t.test('duas submissões simultâneas do mesmo link: uma assinatura, um PDF, um Dossiê', async () => {
    const corpo = corpoAssinatura(vazio.codigo);
    const [r1, r2, r3] = await Promise.all([1, 2, 3].map(() => api('POST', '/api/autorizacoes/assinar', corpo)));
    assert.deepEqual([r1.status, r2.status, r3.status], [200, 200, 200]);
    const reg = ler('autorizacoes').find(a => a.codigo === vazio.codigo);
    assert.equal(reg.status, 'assinado');
    assert.ok(reg.pdfPath && reg.dossiePath);
    const dossies = [];
    const varrer = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) { if (e.name.includes(vazio.codigo)) dossies.push(p); else varrer(p); } } };
    varrer(path.join(STORAGE, 'dossies'));
    assert.equal(dossies.length, 1, 'um único Dossiê: ' + dossies.join(', '));
    const assinadas = ler('logs').filter(l => String(l.mensagem || l.msg || l.descricao || JSON.stringify(l)).includes(`Assinada: ${vazio.codigo}`));
    assert.equal(assinadas.length, 1, 'um único registro de assinatura no log');
  });

  await t.test('após assinar: link deixa de pré-preencher, validação pública íntegra, PDF disponível', async () => {
    assert.equal((await api('GET', `/api/autorizacoes/codigo/${vazio.codigo}`)).j, null);
    const v = (await api('GET', `/api/validar/${vazio.codigo}`)).j;
    assert.equal(v.encontrado, true);
    assert.equal(v.valido, true, JSON.stringify(v.verificacao));
    assert.equal(v.status, 'assinado');
    assert.equal(v.proprietario.cpf, '000.***.***-91', 'CPF mascarado');
    assert.equal(v.pdfDisponivel, true);
    assert.equal((await api('GET', `/api/autorizacoes/${vazio.codigo}/pdf`)).status, 200);
    // Rascunho não assinado não é apresentado como válido.
    const vr = (await api('GET', `/api/validar/${assistido.codigo}`)).j;
    assert.equal(vr.valido, false);
    assert.equal((await api('GET', '/api/validar/NAOEXISTE9')).status, 404);
  });
});
