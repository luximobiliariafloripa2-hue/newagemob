'use strict';
/**
 * Bloco 3 — preços e contratação automática pela InfinitePay.
 *  - Tabela de preços: reajuste único, só em db.planos, preserva preço
 *    personalizado e nunca toca assinaturas/pagamentos.
 *  - Ponta a ponta com uma InfinitePay FALSA local (INFINITEPAY_API_URL só
 *    existe fora de produção): checkout com o preço do cadastro, confirmação
 *    só por payment_check, webhook forjado/repetido, valor divergente,
 *    transaction_nsu reutilizado, renovação por +30 dias. Sem cobrança real.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');
const Datastore = require('nedb-promises');
const { aplicarTabelaPrecos, PLANOS_PADRAO, TABELA_VIGENTE } = require('../src/services/planos/TabelaPrecos');

const RAIZ = path.join(__dirname, '..');
const DIA = 86400000;

test('tabela de preços: reajuste único em db.planos, preserva personalizado, não toca assinaturas', async () => {
  const mem = () => Datastore.create({ inMemoryOnly: true });
  const db = { planos: mem(), config: mem(), subscriptions: mem(), pagamentos: mem() };
  const antigos = { trial: 0, start: 29.90, pro: 49.90, prime: 79.90, corporate: 0, enterprise: 0, unlimited: 0 };
  // Instalação anterior: preço mensal antigo e sem valorAnual.
  for (const { valorAnual, ...p } of PLANOS_PADRAO) await db.planos.insert({ ...p, valorMensal: antigos[p.slug] });
  await db.subscriptions.insert({ imobiliariaId: 'x', planoSlug: 'start', valorMensal: 29.90, status: 'active' });
  await db.pagamentos.insert({ orderNsu: 'o1', planoSlug: 'start', valorCentavos: 2990, status: 'pending' });
  const logs = [];
  const r = await aplicarTabelaPrecos(db, async (t, m) => logs.push(m));
  assert.deepEqual(r.alterados.sort(), ['prime:anual', 'pro:anual', 'pro:mensal', 'start:anual', 'start:mensal']);
  const preco = async (slug) => (await db.planos.findOne({ slug })).valorMensal;
  assert.equal(await preco('start'), 39.90);
  assert.equal(await preco('pro'), 59.90);
  assert.equal(await preco('prime'), 79.90);
  for (const s of ['trial', 'corporate', 'enterprise', 'unlimited']) assert.equal(await preco(s), 0, s);
  const anual = async (slug) => (await db.planos.findOne({ slug })).valorAnual;
  assert.deepEqual([await anual('start'), await anual('pro'), await anual('prime'), await anual('corporate')], [382.80, 574.80, 766.80, undefined]);
  assert.equal((await db.subscriptions.findOne({})).valorMensal, 29.90, 'contrato existente intocado');
  assert.equal((await db.pagamentos.findOne({})).valorCentavos, 2990, 'pedido existente intocado');
  assert.equal(logs.length, 1);
  // Segunda execução: nada muda, nem um preço editado depois pelo Super Admin.
  await db.planos.update({ slug: 'start' }, { $set: { valorMensal: 44.90 } });
  assert.equal((await aplicarTabelaPrecos(db)).aplicada, false);
  assert.equal(await preco('start'), 44.90);

  // Instalação com preço personalizado antes do reajuste: preservado.
  const db2 = { planos: mem(), config: mem() };
  for (const p of PLANOS_PADRAO) await db2.planos.insert({ ...p, valorMensal: p.slug === 'start' ? 34.90 : antigos[p.slug], ...(p.slug === 'pro' ? { valorAnual: 500 } : {}) });
  const r2 = await aplicarTabelaPrecos(db2);
  assert.deepEqual(r2.preservados, ['start:mensal']);
  assert.equal((await db2.planos.findOne({ slug: 'pro' })).valorAnual, 500, 'anual personalizado preservado');
  assert.equal((await db2.planos.findOne({ slug: 'start' })).valorMensal, 34.90);
  assert.equal((await db2.planos.findOne({ slug: 'pro' })).valorMensal, 59.90);

  // Instalação nova (seed já na tabela vigente): nada a alterar.
  const db3 = { planos: mem(), config: mem() };
  for (const p of PLANOS_PADRAO) await db3.planos.insert(p);
  assert.deepEqual((await aplicarTabelaPrecos(db3)).alterados, []);
  assert.equal(TABELA_VIGENTE.precos.start.novo, 39.90);
});

// InfinitePay falsa: POST /links e POST /payment_check, com estado por pedido.
async function infinitepayFalsa(t) {
  const estado = { links: [], checks: [], respostaCheck: new Map() };
  const srv = http.createServer((req, res) => {
    let corpo = '';
    req.on('data', d => { corpo += d; });
    req.on('end', () => {
      const j = JSON.parse(corpo || '{}');
      res.setHeader('content-type', 'application/json');
      if (req.headers['x-api-key'] !== 'chave-ficticia-teste') { res.statusCode = 401; return res.end('{}'); }
      if (req.method === 'POST' && req.url === '/links') {
        estado.links.push(j);
        return res.end(JSON.stringify({ url: `https://checkout.infinitepay.io/agemob-teste/${j.order_nsu}` }));
      }
      if (req.method === 'POST' && req.url === '/payment_check') {
        estado.checks.push(j);
        const r = estado.respostaCheck.get(`${j.order_nsu}|${j.transaction_nsu}`) || { success: true, paid: false };
        return res.end(JSON.stringify(r));
      }
      res.statusCode = 404; res.end('{}');
    });
  });
  await new Promise(ok => srv.listen(0, '127.0.0.1', ok));
  t.after(() => srv.close());
  return { url: `http://127.0.0.1:${srv.address().port}`, estado };
}

async function subir(t, urlIp, envExtra = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agemob-pag-test-'));
  const DATA = path.join(tmp, 'data');
  fs.mkdirSync(DATA, { recursive: true });
  const porta = 20000 + Math.floor(Math.random() * 20000);
  const filho = spawn(process.execPath, ['server.js'], { cwd: RAIZ, env: {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, NODE_ENV: 'development', PORT: String(porta),
    DATA_DIR: DATA, STORAGE_DIR: path.join(tmp, 'storage'), BASE_URL: `http://127.0.0.1:${porta}`,
    JWT_SECRET: 'jwt-teste-' + crypto.randomBytes(8).toString('hex'), SUPER_ADMIN_PASS: 'Sup3r-teste-123',
    BREVO_API_KEY: '', BREVO_SENDER: '',
    INFINITEPAY_API_URL: urlIp, INFINITEPAY_API_KEY: 'chave-ficticia-teste', INFINITEPAY_HANDLE: 'agemob-teste',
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
    const headers = { 'x-forwarded-for': `10.90.${Math.floor(ip / 250) % 250}.${ip++ % 250 + 1}` };
    if (corpo !== undefined) headers['content-type'] = 'application/json';
    if (token) headers.authorization = 'Bearer ' + token;
    const r = await fetch(`http://127.0.0.1:${porta}${url}`, { method: metodo, headers, body: corpo === undefined ? undefined : JSON.stringify(corpo) });
    let j = null; try { j = await r.json(); } catch {}
    return { status: r.status, j };
  };
  const ler = (nome) => { const u = {}; try { for (const l of fs.readFileSync(path.join(DATA, nome + '.db'), 'utf8').split('\n').filter(Boolean)) { const d = JSON.parse(l); if (d.$$indexCreated) continue; if (d.$$deleted) delete u[d._id]; else u[d._id] = d; } } catch {} return Object.values(u); };
  return { api, ler, porta };
}

test('contratação automática: checkout com preço do cadastro, confirmação oficial e proteções', { timeout: 180000 }, async (t) => {
  const ipf = await infinitepayFalsa(t);
  const { api, ler } = await subir(t, ipf.url);

  await t.test('página comercial: só Start, Pro e Prime, com os preços novos', async () => {
    const pub = (await api('GET', '/api/planos/publicos')).j;
    assert.deepEqual(pub.map(p => [p.slug, p.valorMensal, p.limite, p.maxUsuarios]),
      [['start', 39.90, 10, 1], ['pro', 59.90, 25, 6], ['prime', 79.90, 40, 11]]);
  });

  const cad = await api('POST', '/api/cadastro', { tipoCliente: 'imobiliaria', nome: 'Imob Pagante', cnpj: '44.444.444/0001-44', creci: 'J-44', responsavel: 'Resp', email: 'pag@teste.invalid', senha: 'senha123', telefone: '48999999999' });
  assert.equal(cad.status, 200, JSON.stringify(cad.j));
  const tok = cad.j.token, imobId = cad.j.user.imobiliariaId;
  const planos = (await api('GET', '/api/pagamentos/planos', undefined, tok)).j;
  const pro = planos.find(p => p.nome === 'Pro');
  const todos = (await api('POST', '/api/auth/login', { email: 'admin@agemob.com.br', senha: 'Sup3r-teste-123' })).j;
  const planosSA = (await api('GET', '/api/admin/planos', undefined, todos.token)).j;
  const pedido = (orderNsu) => ler('pagamentos').find(p => p.orderNsu === orderNsu);
  const assinatura = () => ler('subscriptions').filter(s => s.imobiliariaId === imobId).sort((a, b) => (b.atualizadoEm || '').localeCompare(a.atualizadoEm || ''))[0];
  const webhook = (orderNsu, transactionNsu) => api('POST', '/api/webhooks/infinitepay', { order_nsu: orderNsu, transaction_nsu: transactionNsu, invoice_slug: 'fatura-' + transactionNsu, amount: 1, paid_amount: 1 });

  let ordem;
  await t.test('checkout: escolhe o plano e o link sai com o valor do cadastro ativo', async () => {
    assert.deepEqual(planos.map(p => [p.nome, p.valorMensal]), [['Start', 39.90], ['Pro', 59.90], ['Prime', 79.90]]);
    const r = await api('POST', '/api/pagamentos/criar', { planoId: pro._id, valorCentavos: 100 }, tok);
    assert.equal(r.status, 200, JSON.stringify(r.j));
    assert.match(r.j.checkoutUrl, /^https:\/\/checkout\.infinitepay\.io\//);
    ordem = r.j.orderNsu;
    const enviado = ipf.estado.links.at(-1);
    assert.equal(enviado.items[0].price, 5990, 'preço do cadastro, nunca do navegador');
    assert.equal(enviado.order_nsu, ordem);
    assert.equal(enviado.handle, 'agemob-teste');
    assert.equal(enviado.options.single_payment, true);
    assert.match(enviado.webhook_url, /\/api\/webhooks\/infinitepay$/);
    assert.equal(pedido(ordem).valorCentavos, 5990);
    assert.equal(pedido(ordem).status, 'pending');
  });

  await t.test('planos que não se vendem e papéis sem permissão são recusados', async () => {
    for (const slug of ['trial', 'corporate', 'enterprise', 'unlimited']) {
      const id = planosSA.find(p => p.slug === slug)._id;
      assert.equal((await api('POST', '/api/pagamentos/criar', { planoId: id }, tok)).status, 422, slug);
    }
    assert.equal((await api('POST', '/api/pagamentos/criar', { planoId: { $ne: null } }, tok)).status, 422);
    assert.equal((await api('POST', '/api/pagamentos/criar', { planoId: pro._id })).status, 401);
  });

  await t.test('webhook forjado, não pago ou com valor divergente não ativa nada', async () => {
    // Pedido inexistente: 200 e nada consultado.
    const antes = ipf.estado.checks.length;
    assert.equal((await webhook(crypto.randomUUID(), 'TX-FALSO')).status, 200);
    assert.equal(ipf.estado.checks.length, antes);
    // Pedido real, mas a InfinitePay diz não pago.
    assert.equal((await webhook(ordem, 'TX-NAOPAGO')).status, 200);
    assert.equal(pedido(ordem).status, 'pending');
    // Pago, mas com valor diferente do pedido.
    ipf.estado.respostaCheck.set(`${ordem}|TX-DIVERGE`, { success: true, paid: true, amount: 3990, paid_amount: 3990, capture_method: 'pix' });
    assert.equal((await webhook(ordem, 'TX-DIVERGE')).status, 200);
    assert.equal(pedido(ordem).status, 'pending');
    assert.ok(ler('logs').some(l => /valor divergente/.test(l.mensagem || '')), 'alerta registrado');
    // Ainda em trial: segunda autorização bloqueada.
    assert.equal((await api('POST', '/api/autorizacoes', undefined, tok)).status, 200);
    assert.equal((await api('POST', '/api/autorizacoes', undefined, tok)).status, 402);
    const r = await api('GET', `/api/pagamentos/${ordem}`, undefined, tok);
    assert.equal(r.j.status, 'pending');
  });

  let venc1;
  await t.test('pagamento confirmado pela InfinitePay: plano ativo por 30 dias', async () => {
    ipf.estado.respostaCheck.set(`${ordem}|TX-OK-1`, { success: true, paid: true, amount: 5990, paid_amount: 5990, capture_method: 'pix' });
    assert.equal((await webhook(ordem, 'TX-OK-1')).status, 200);
    const p = pedido(ordem);
    assert.deepEqual([p.status, p.aplicacaoStatus, p.transactionNsu, p.metodo], ['approved', 'applied', 'TX-OK-1', 'pix']);
    const sub = assinatura();
    assert.equal(sub.status, 'active');
    assert.equal(sub.planoSlug, 'pro');
    assert.equal(sub.limiteAutorizacoes, 25);
    assert.equal(sub.valorMensal, 59.90);
    venc1 = Date.parse(sub.planoVencimento);
    assert.ok(Math.abs(venc1 - (Date.now() + 30 * DIA)) < 5 * 60000, '30 dias a partir de agora');
    assert.equal((await api('POST', '/api/autorizacoes', undefined, tok)).status, 200, 'acesso liberado');
    assert.equal((await api('GET', `/api/pagamentos/${ordem}`, undefined, tok)).j.status, 'approved');
  });

  await t.test('notificação repetida e retorno do navegador não reaplicam', async () => {
    const checks = ipf.estado.checks.length;
    assert.equal((await webhook(ordem, 'TX-OK-1')).status, 200);
    assert.equal((await api('GET', `/api/pagamentos/${ordem}?transaction_nsu=TX-OK-1&slug=fatura-TX-OK-1`, undefined, tok)).j.status, 'approved');
    assert.equal(ipf.estado.checks.length, checks, 'nada consultado de novo');
    assert.equal(Date.parse(assinatura().planoVencimento), venc1, 'vencimento inalterado');
    assert.equal(ler('pagamentos').filter(p => p.status === 'approved').length, 1);
  });

  await t.test('transaction_nsu de um pagamento não vale para outro pedido', async () => {
    const r = await api('POST', '/api/pagamentos/criar', { planoId: pro._id }, tok);
    const ordem2 = r.j.orderNsu;
    ipf.estado.respostaCheck.set(`${ordem2}|TX-OK-1`, { success: true, paid: true, amount: 5990, paid_amount: 5990 });
    assert.equal((await webhook(ordem2, 'TX-OK-1')).status, 200);
    assert.equal(pedido(ordem2).status, 'pending');
    assert.equal(Date.parse(assinatura().planoVencimento), venc1);
  });

  await t.test('confirmações simultâneas do mesmo pedido: uma única ativação', async () => {
    const r = await api('POST', '/api/pagamentos/criar', { planoId: pro._id }, tok);
    const ordem3 = r.j.orderNsu;
    ipf.estado.respostaCheck.set(`${ordem3}|TX-OK-3`, { success: true, paid: true, amount: 5990, paid_amount: 5990 });
    const rs = await Promise.all([webhook(ordem3, 'TX-OK-3'), webhook(ordem3, 'TX-OK-3'),
      api('GET', `/api/pagamentos/${ordem3}?transaction_nsu=TX-OK-3&slug=fatura-TX-OK-3`, undefined, tok)]);
    assert.ok(rs.every(x => x.status === 200));
    assert.equal(pedido(ordem3).aplicacaoStatus, 'applied');
    // Renovação: +30 dias a partir do vencimento ainda válido, uma única vez.
    const venc2 = Date.parse(assinatura().planoVencimento);
    assert.ok(Math.abs(venc2 - (venc1 + 30 * DIA)) < 60000, `renovado uma vez: ${(venc2 - venc1) / DIA} dias`);
    assert.equal(ler('logs').filter(l => /aplicado por pagamento InfinitePay/.test(l.mensagem || '') && (l.mensagem || '').includes(ordem3)).length, 1);
  });

  await t.test('Super Admin altera preço e limite: contratos e pagamentos existentes preservados; vale para novas compras e renovações', async () => {
    const pagamentosAntes = JSON.stringify(ler('pagamentos').map(p => [p.orderNsu, p.valorCentavos, p.status]).sort());
    const subAntes = assinatura();
    const imobAntes = ler('imobiliarias').find(i => i._id === imobId);
    const usuariosAntes = (await api('GET', '/api/corretores', undefined, tok)).j.usuarios.limite;
    assert.equal(usuariosAntes, 6, 'contratou o Pro com 6 usuários (1 gestor + 5 corretores)');
    const r = await api('PUT', `/api/admin/planos/${pro._id}`, { nome: 'Pro', limite: 30, valorMensal: 69.90, maxUsuarios: 8, ativo: true }, todos.token);
    assert.equal(r.status, 200, JSON.stringify(r.j));
    const subDepois = assinatura();
    assert.equal(subDepois.valorMensal, 59.90, 'valor do contrato preservado');
    assert.equal(subDepois.limiteAutorizacoes, subAntes.limiteAutorizacoes, 'limite do contrato preservado');
    assert.equal(subDepois.planoVencimento, subAntes.planoVencimento);
    assert.equal(ler('imobiliarias').find(i => i._id === imobId).limiteAutorizacoes, imobAntes.limiteAutorizacoes);
    assert.equal(JSON.stringify(ler('pagamentos').map(p => [p.orderNsu, p.valorCentavos, p.status]).sort()), pagamentosAntes, 'pagamentos intocados');
    assert.equal((await api('GET', '/api/uso-plano', undefined, tok)).j.limite, 25);
    assert.equal(ler('imobiliarias').find(i => i._id === imobId).maxUsuarios, 6, 'usuários do contrato preservados');
    assert.equal((await api('GET', '/api/corretores', undefined, tok)).j.usuarios.limite, 6);
    // Nova contratação/renovação: preço e limite novos.
    const nova = await api('POST', '/api/pagamentos/criar', { planoId: pro._id }, tok);
    assert.equal(ipf.estado.links.at(-1).items[0].price, 6990);
    ipf.estado.respostaCheck.set(`${nova.j.orderNsu}|TX-OK-4`, { success: true, paid: true, amount: 6990, paid_amount: 6990 });
    assert.equal((await webhook(nova.j.orderNsu, 'TX-OK-4')).status, 200);
    const renovada = assinatura();
    assert.equal(renovada.valorMensal, 69.90);
    assert.equal(renovada.limiteAutorizacoes, 30);
    assert.equal((await api('GET', '/api/uso-plano', undefined, tok)).j.limite, 30);
    assert.equal(renovada.maxUsuarios, 8, 'renovação aplica o novo limite de usuários');
    assert.equal((await api('GET', '/api/corretores', undefined, tok)).j.usuarios.limite, 8);
  });
});
