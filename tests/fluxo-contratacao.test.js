'use strict';
/**
 * Fluxo de contratação a partir da landing (cadastro → checkout).
 *  - Caminho gratuito: "Começar teste grátis" continua criando conta em trial.
 *  - Caminho pago: cadastro com intenção de contratar cria a MESMA conta (trial,
 *    sem plano pago); o plano só muda após pagamento confirmado.
 *  - E-mail já cadastrado: nenhuma conta nova; login retoma a contratação sem
 *    criar outra assinatura.
 *  - INFINITEPAY_DESATIVADO=true: cadastro permitido, pagamento recusado (503)
 *    sem gravar pedido nem alterar a assinatura.
 * Servidor isolado (DATA_DIR temporário) e InfinitePay FALSA local. Sem cobrança real.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');

const RAIZ = path.join(__dirname, '..');

async function infinitepayFalsa(t) {
  const estado = { links: [] };
  const srv = http.createServer((req, res) => {
    let corpo = '';
    req.on('data', d => { corpo += d; });
    req.on('end', () => {
      const j = JSON.parse(corpo || '{}');
      res.setHeader('content-type', 'application/json');
      if (req.headers['x-api-key'] !== 'chave-ficticia-teste') { res.statusCode = 401; return res.end('{}'); }
      if (req.url === '/links') { estado.links.push(j); return res.end(JSON.stringify({ url: `https://checkout.infinitepay.io/agemob-teste/${j.order_nsu}` })); }
      if (req.url === '/payment_check') return res.end(JSON.stringify({ success: true, paid: false }));
      res.statusCode = 404; res.end('{}');
    });
  });
  await new Promise(ok => srv.listen(0, '127.0.0.1', ok));
  t.after(() => srv.close());
  return { url: `http://127.0.0.1:${srv.address().port}`, estado };
}

async function subir(t, envExtra = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agemob-contratacao-test-'));
  const DATA = path.join(tmp, 'data');
  fs.mkdirSync(DATA, { recursive: true });
  const porta = 20000 + Math.floor(Math.random() * 20000);
  const filho = spawn(process.execPath, ['server.js'], { cwd: RAIZ, env: {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, NODE_ENV: 'development', PORT: String(porta),
    DATA_DIR: DATA, STORAGE_DIR: path.join(tmp, 'storage'), BASE_URL: `http://127.0.0.1:${porta}`,
    JWT_SECRET: 'jwt-teste-' + crypto.randomBytes(8).toString('hex'), SUPER_ADMIN_PASS: 'Sup3r-teste-123',
    BREVO_API_KEY: '', BREVO_SENDER: '',
    DOSSIE_SIGNING_PRIVATE_KEY: crypto.generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }), ...envExtra } });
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
    const headers = { 'x-forwarded-for': `10.92.${Math.floor(ip / 250) % 250}.${ip++ % 250 + 1}` };
    if (corpo !== undefined) headers['content-type'] = 'application/json';
    if (token) headers.authorization = 'Bearer ' + token;
    const r = await fetch(`http://127.0.0.1:${porta}${url}`, { method: metodo, headers, body: corpo === undefined ? undefined : JSON.stringify(corpo) });
    let j = null; try { j = await r.json(); } catch {}
    return { status: r.status, j };
  };
  const ler = (nome) => { const u = {}; try { for (const l of fs.readFileSync(path.join(DATA, nome + '.db'), 'utf8').split('\n').filter(Boolean)) { const d = JSON.parse(l); if (d.$$indexCreated) continue; if (d.$$deleted) delete u[d._id]; else u[d._id] = d; } } catch {} return Object.values(u); };
  const pagina = async (url) => (await fetch(`http://127.0.0.1:${porta}${url}`)).text();
  return { api, ler, pagina };
}

const corpoCadastro = (sufixo, extra = {}) => ({ tipoCliente: 'corretor', nome: 'Corretor ' + sufixo, cpf: '123.456.789-0' + (sufixo.length % 10),
  creci: '1234-F', responsavel: 'Corretor ' + sufixo, email: `${sufixo}@contratacao.test`, senha: 'senha123', telefone: '48999999999', ...extra });

test('contratação pela landing: gratuito, pago, conta existente e duplicidade', { timeout: 180000 }, async (t) => {
  const ipf = await infinitepayFalsa(t);
  const { api, ler, pagina } = await subir(t, { INFINITEPAY_API_URL: ipf.url, INFINITEPAY_API_KEY: 'chave-ficticia-teste', INFINITEPAY_HANDLE: 'agemob-teste' });

  await t.test('landing: cadastro em modo contratação sem selo de teste grátis; teste grátis preservado', async () => {
    const html = await pagina('/');
    assert.match(html, /Criar conta para contratar/);
    assert.match(html, /\.modo-contratar \.trial-badge\{display:none\}/);
    assert.match(html, /onclick="SoundManager\.click\(\);abrirCadastro\(\)">Começar teste grátis</);
    assert.match(html, /intencao:window\._planoEscolhido\?'contratar':'teste'/);
    const login = await pagina('/login');
    assert.match(login, /id="loginContratacao"/);
    assert.match(login, /function seguirParaContratacao/);
  });

  await t.test('caminho gratuito: conta nova em trial, como antes', async () => {
    const r = await api('POST', '/api/cadastro', corpoCadastro('gratis', { intencao: 'teste' }));
    assert.equal(r.status, 200, JSON.stringify(r.j));
    const a = await api('GET', '/api/minha-assinatura', undefined, r.j.token);
    assert.equal(a.j.acesso.statusEfetivo, 'trial_ativo');
  });

  let pago;
  await t.test('caminho pago: conta criada sem plano pago; checkout gera link, plano só após confirmação', async () => {
    const r = await api('POST', '/api/cadastro', corpoCadastro('pago', { intencao: 'contratar', plano: 'prime' }));
    assert.equal(r.status, 200, JSON.stringify(r.j));
    pago = { token: r.j.token, id: r.j.user.imobiliariaId };
    const subs = ler('subscriptions').filter(s => s.imobiliariaId === pago.id);
    assert.equal(subs.length, 1);
    assert.equal(subs[0].status, 'trial', 'plano escolhido na landing não é aplicado no cadastro');
    const planos = (await api('GET', '/api/pagamentos/planos', undefined, pago.token)).j;
    const pro = planos.find(p => p.slug === 'pro');
    const c = await api('POST', '/api/pagamentos/criar', { planoId: pro._id, periodicidade: 'anual' }, pago.token);
    assert.equal(c.status, 200, JSON.stringify(c.j));
    assert.match(c.j.checkoutUrl, /^https:\/\/checkout\.infinitepay\.io\//);
    assert.equal(ipf.estado.links.length, 1);
    const a = await api('GET', '/api/minha-assinatura', undefined, pago.token);
    assert.equal(a.j.acesso.statusEfetivo, 'trial_ativo', 'sem pagamento confirmado, nada é ativado');
    const peds = ler('pagamentos').filter(p => p.imobiliariaId === pago.id);
    assert.equal(peds.length, 1);
    assert.equal(peds[0].status, 'pending');
  });

  await t.test('e-mail já cadastrado: nenhuma conta nova; login retoma sem nova assinatura', async () => {
    const antesUsuarios = ler('usuarios').length, antesImobs = ler('imobiliarias').length, antesSubs = ler('subscriptions').length;
    const d = await api('POST', '/api/cadastro', corpoCadastro('pago', { intencao: 'contratar', email: 'PAGO@contratacao.test' }));
    assert.equal(d.status, 422);
    assert.match(d.j.erro, /cadastrado/i);
    assert.equal(ler('usuarios').length, antesUsuarios);
    assert.equal(ler('imobiliarias').length, antesImobs);
    assert.equal(ler('subscriptions').length, antesSubs);
    const l = await api('POST', '/api/auth/login', { email: 'pago@contratacao.test', senha: 'senha123' });
    assert.equal(l.status, 200);
    assert.equal(l.j.user.role, 'admin');
    const planos = await api('GET', '/api/pagamentos/planos', undefined, l.j.token);
    assert.equal(planos.status, 200);
    assert.equal(ler('subscriptions').filter(s => s.imobiliariaId === pago.id).length, 1, 'assinatura existente preservada');
  });
});

test('INFINITEPAY_DESATIVADO=true: cadastro permitido, pagamento indisponível sem simular contratação', { timeout: 180000 }, async (t) => {
  const { api, ler } = await subir(t, { INFINITEPAY_DESATIVADO: 'true' });
  const cfg = await api('GET', '/api/config-publica');
  assert.equal(cfg.j.pagamentoDisponivel, false);
  const r = await api('POST', '/api/cadastro', corpoCadastro('homolog', { intencao: 'contratar', plano: 'pro' }));
  assert.equal(r.status, 200, JSON.stringify(r.j));
  const planos = (await api('GET', '/api/pagamentos/planos', undefined, r.j.token)).j;
  const c = await api('POST', '/api/pagamentos/criar', { planoId: planos.find(p => p.slug === 'pro')._id, periodicidade: 'mensal' }, r.j.token);
  assert.equal(c.status, 503);
  assert.match(c.j.erro, /indisponível/);
  assert.equal(ler('pagamentos').length, 0, 'nenhum pedido gravado');
  const a = await api('GET', '/api/minha-assinatura', undefined, r.j.token);
  assert.equal(a.j.acesso.statusEfetivo, 'trial_ativo', 'plano pago não ativado');
});
