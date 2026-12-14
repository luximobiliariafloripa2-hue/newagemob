'use strict';
/**
 * Bloco 3 — planos mensais e anuais.
 *  - Unidade: condições (valor, desconto, parcela de referência), vencimento
 *    +12 meses de calendário, lembretes de vencimento 30/15/7/0.
 *  - Ponta a ponta com InfinitePay FALSA local: anual = UMA cobrança do total,
 *    parcelamento escolhido pelo comprador (taxas com ele por padrão), 12
 *    meses de acesso com limite MENSAL, reuso do link em aberto, migração
 *    mensal → anual sem perder dias, estorno pelo Super Admin, filtros e
 *    isolamento. Sem cobrança real.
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
const { condicoesPlano, calcularVencimento, PLANOS_PADRAO } = require('../src/services/planos/TabelaPrecos');
const { marcoDevido, executarLembretes } = require('../src/services/assinatura/LembretesVencimento');

const RAIZ = path.join(__dirname, '..');
const DIA = 86400000;
const plano = (slug) => PLANOS_PADRAO.find(p => p.slug === slug);

test('condições: mensal e anual calculados só pelo cadastro', () => {
  const esperado = { start: [3990, 38280, 47880, 9600, 3190], pro: [5990, 57480, 71880, 14400, 4790], prime: [7990, 76680, 95880, 19200, 6390] };
  for (const [slug, [mensal, total, original, desconto, parcela]] of Object.entries(esperado)) {
    const m = condicoesPlano(plano(slug), 'mensal');
    const a = condicoesPlano(plano(slug), 'anual');
    assert.equal(m.valorCentavos, mensal, slug);
    assert.deepEqual([a.valorCentavos, a.valorOriginalCentavos, a.descontoCentavos, a.parcelaReferenciaCentavos, a.meses], [total, original, desconto, parcela, 12], slug);
  }
  for (const slug of ['trial', 'corporate', 'enterprise', 'unlimited']) {
    assert.equal(condicoesPlano(plano(slug), 'mensal'), null, slug);
    assert.equal(condicoesPlano(plano(slug), 'anual'), null, slug);
  }
  assert.equal(condicoesPlano({ ...plano('pro'), valorAnual: undefined }, 'anual'), null, 'sem valorAnual: sem anual');
  assert.equal(condicoesPlano({ ...plano('pro'), valorAnual: 59.90 * 12 + 1 }, 'anual'), null, 'anual acima de 12 mensalidades');
  assert.equal(condicoesPlano({ ...plano('pro'), ativo: false }, 'anual'), null);
  assert.equal(condicoesPlano(plano('pro'), 'semestral'), null);
});

test('vencimento: mensal +30 dias; anual +12 meses de calendário sem estourar o mês', () => {
  const d = (s) => new Date(s);
  assert.equal(calcularVencimento(d('2026-12-14T15:00:00Z'), 'mensal').toISOString(), '2027-01-13T15:00:00.000Z');
  assert.equal(calcularVencimento(d('2026-12-14T15:00:00Z'), 'anual').toISOString(), '2027-12-14T15:00:00.000Z');
  assert.equal(calcularVencimento(d('2027-01-31T12:00:00Z'), 'anual').toISOString(), '2028-01-31T12:00:00.000Z');
  assert.equal(calcularVencimento(d('2028-02-29T12:00:00Z'), 'anual').toISOString(), '2029-02-28T12:00:00.000Z');
});

test('lembretes de vencimento: 30/15/7/0 dias, uma vez cada, só anual, marcados só após envio', async () => {
  const venc = '2027-12-14T15:00:00.000Z';
  const base = { periodicidade: 'anual', planoVencimento: venc };
  const em = (dias) => new Date(Date.parse(venc) - dias * DIA);
  assert.equal(marcoDevido(base, em(45)), null);
  assert.equal(marcoDevido(base, em(30)), 30);
  assert.equal(marcoDevido(base, em(20)), 30, 'ainda na janela dos 30');
  assert.equal(marcoDevido(base, em(10)), 15);
  assert.equal(marcoDevido(base, em(3)), 7);
  assert.equal(marcoDevido(base, em(0)), 0);
  assert.equal(marcoDevido(base, em(-3)), null, 'vencido há dias: nada');
  assert.equal(marcoDevido({ ...base, periodicidade: 'mensal' }, em(5)), null, 'mensal não recebe');

  const mem = () => Datastore.create({ inMemoryOnly: true });
  const db = { subscriptions: mem(), imobiliarias: mem(), usuarios: mem() };
  await db.imobiliarias.insert({ _id: 'IMOB1', nome: 'Imob <b>Ficta</b>', email: 'imob@teste.invalid', status: 'ativo' });
  await db.usuarios.insert({ imobiliariaId: 'IMOB1', role: 'admin', email: 'titular@teste.invalid', ativo: true });
  await db.subscriptions.insert({ imobiliariaId: 'IMOB1', planoSlug: 'pro', planoNome: 'Pro', criadoEm: '2026-12-14T00:00:00Z', ...base });
  const enviados = [];
  let falhar = true;
  const enviarEmail = async (destino, assunto, texto, html) => { if (falhar) throw new Error('brevo'); enviados.push({ destino, assunto, texto, html }); };
  // Falha de envio: não marca; tenta de novo depois.
  assert.deepEqual(await executarLembretes({ db, enviarEmail, baseUrl: 'https://agemob.invalid', agora: em(29) }), { enviados: 0, falhas: 1 });
  falhar = false;
  assert.equal((await executarLembretes({ db, enviarEmail, baseUrl: 'https://agemob.invalid', agora: em(29) })).enviados, 1);
  assert.equal((await executarLembretes({ db, enviarEmail, baseUrl: 'https://agemob.invalid', agora: em(28) })).enviados, 0, 'não repete');
  assert.equal(enviados[0].destino, 'titular@teste.invalid');
  assert.match(enviados[0].assunto, /vence em 30 dias/);
  assert.match(enviados[0].texto, /checkout\.html\?plano=pro&periodo=anual/);
  assert.match(enviados[0].texto, /Não há renovação automática/);
  assert.ok(enviados[0].html.includes('Imob &lt;b&gt;Ficta&lt;/b&gt;'), 'nome escapado no HTML');
  // Pulou direto para 5 dias: só o de 7, sem mandar o de 15 atrasado.
  assert.equal((await executarLembretes({ db, enviarEmail, baseUrl: 'https://agemob.invalid', agora: em(5) })).enviados, 1);
  assert.match(enviados[1].assunto, /vence em 7 dias/);
  assert.equal((await executarLembretes({ db, enviarEmail, baseUrl: 'https://agemob.invalid', agora: em(0) })).enviados, 1);
  assert.match(enviados[2].assunto, /vence hoje/);
  // Renovado: novo vencimento recomeça a série.
  await db.subscriptions.update({ imobiliariaId: 'IMOB1' }, { $set: { planoVencimento: '2028-12-14T15:00:00.000Z' } });
  assert.equal((await executarLembretes({ db, enviarEmail, baseUrl: 'https://agemob.invalid', agora: new Date('2028-11-14T15:00:00Z') })).enviados, 1);
});

// ── Ponta a ponta ──
async function infinitepayFalsa(t) {
  const estado = { links: [], checks: [], respostaCheck: new Map() };
  const srv = http.createServer((req, res) => {
    let corpo = '';
    req.on('data', d => { corpo += d; });
    req.on('end', () => {
      const j = JSON.parse(corpo || '{}');
      res.setHeader('content-type', 'application/json');
      if (req.headers['x-api-key'] !== 'chave-ficticia-teste') { res.statusCode = 401; return res.end('{}'); }
      if (req.url === '/links') { estado.links.push(j); return res.end(JSON.stringify({ url: `https://checkout.infinitepay.io/agemob-teste/${j.order_nsu}` })); }
      if (req.url === '/payment_check') { estado.checks.push(j); return res.end(JSON.stringify(estado.respostaCheck.get(`${j.order_nsu}|${j.transaction_nsu}`) || { success: true, paid: false })); }
      res.statusCode = 404; res.end('{}');
    });
  });
  await new Promise(ok => srv.listen(0, '127.0.0.1', ok));
  t.after(() => srv.close());
  return { url: `http://127.0.0.1:${srv.address().port}`, estado };
}

async function subir(t, urlIp, envExtra = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agemob-anual-test-'));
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
    const headers = { 'x-forwarded-for': `10.91.${Math.floor(ip / 250) % 250}.${ip++ % 250 + 1}` };
    if (corpo !== undefined) headers['content-type'] = 'application/json';
    if (token) headers.authorization = 'Bearer ' + token;
    const r = await fetch(`http://127.0.0.1:${porta}${url}`, { method: metodo, headers, body: corpo === undefined ? undefined : JSON.stringify(corpo) });
    let j = null; try { j = await r.json(); } catch {}
    return { status: r.status, j };
  };
  const ler = (nome) => { const u = {}; try { for (const l of fs.readFileSync(path.join(DATA, nome + '.db'), 'utf8').split('\n').filter(Boolean)) { const d = JSON.parse(l); if (d.$$indexCreated) continue; if (d.$$deleted) delete u[d._id]; else u[d._id] = d; } } catch {} return Object.values(u); };
  return { api, ler };
}

test('contratação anual ponta a ponta', { timeout: 240000 }, async (t) => {
  const ipf = await infinitepayFalsa(t);
  const { api, ler } = await subir(t, ipf.url);
  const sa = (await api('POST', '/api/auth/login', { email: 'admin@agemob.com.br', senha: 'Sup3r-teste-123' })).j.token;
  const conta = async (sufixo, cnpj) => {
    const r = await api('POST', '/api/cadastro', { tipoCliente: 'imobiliaria', nome: 'Imob ' + sufixo, cnpj, creci: 'J-' + sufixo, responsavel: 'R', email: `${sufixo}@teste.invalid`, senha: 'senha123', telefone: '48999999999' });
    assert.equal(r.status, 200, JSON.stringify(r.j));
    return { token: r.j.token, id: r.j.user.imobiliariaId };
  };
  const A = await conta('anual', '55.555.555/0001-55');
  const B = await conta('outro', '66.666.666/0001-66');
  const planos = (await api('GET', '/api/pagamentos/planos', undefined, A.token)).j;
  const id = (slug) => planos.find(p => p.slug === slug)._id;
  const pedido = (o) => ler('pagamentos').find(p => p.orderNsu === o);
  const sub = (imobId) => ler('subscriptions').filter(s => s.imobiliariaId === imobId).sort((a, b) => (b.atualizadoEm || '').localeCompare(a.atualizadoEm || ''))[0];
  const webhook = (o, tx) => api('POST', '/api/webhooks/infinitepay', { order_nsu: o, transaction_nsu: tx, invoice_slug: 'f-' + tx });
  const pagar = async (o, tx, valor, extra = {}) => {
    ipf.estado.respostaCheck.set(`${o}|${tx}`, { success: true, paid: true, amount: valor, paid_amount: valor, capture_method: 'credit_card', installments: 1, ...extra });
    assert.equal((await webhook(o, tx)).status, 200);
  };

  await t.test('página comercial e checkout recebem as condições anuais do servidor', async () => {
    const pub = (await api('GET', '/api/planos/publicos')).j;
    assert.deepEqual(pub.map(p => [p.slug, p.condicoes.anual.valorCentavos, p.condicoes.anual.descontoCentavos, p.condicoes.anual.parcelaReferenciaCentavos]),
      [['start', 38280, 9600, 3190], ['pro', 57480, 14400, 4790], ['prime', 76680, 19200, 6390]]);
    assert.equal((await api('GET', '/api/config-publica')).j.parcelasSemJuros, 12, 'anual em 12x sem juros (decisão aprovada)');
    assert.equal((await api('GET', '/api/config-publica')).j.pagamentoDisponivel, true);
    assert.equal(planos.length, 3);
    assert.ok(planos.every(p => p.condicoes.anual && p.parcelasSemJuros === 12));
  });

  let ordemAnual;
  await t.test('anual gera UMA cobrança do total; valor do navegador ignorado; link em aberto é reaproveitado', async () => {
    assert.equal((await api('POST', '/api/pagamentos/criar', { planoId: id('start'), periodicidade: 'semestral' }, A.token)).status, 422);
    const r = await api('POST', '/api/pagamentos/criar', { planoId: id('start'), periodicidade: 'anual', valorCentavos: 100, valorAnual: 1 }, A.token);
    assert.equal(r.status, 200, JSON.stringify(r.j));
    ordemAnual = r.j.orderNsu;
    const link = ipf.estado.links.at(-1);
    assert.deepEqual(link.items, [{ quantity: 1, price: 38280, description: 'AGEMOB — Plano Start anual (12 meses)' }]);
    assert.equal(link.options.assured_installments, 12, 'anual: taxas das 12 parcelas absorvidas pelo AGEMOB');
    assert.equal(link.options.single_payment, true);
    const p = pedido(ordemAnual);
    assert.deepEqual([p.periodicidade, p.valorCentavos, p.valorOriginalCentavos, p.descontoCentavos], ['anual', 38280, 47880, 9600]);
    // Mesma compra de novo: mesmo link, nenhuma cobrança nova.
    const n = ipf.estado.links.length;
    const r2 = await api('POST', '/api/pagamentos/criar', { planoId: id('start'), periodicidade: 'anual' }, A.token);
    assert.deepEqual([r2.j.orderNsu, r2.j.reaproveitado, ipf.estado.links.length], [ordemAnual, true, n]);
    // Outra periodicidade: pedido distinto.
    const r3 = await api('POST', '/api/pagamentos/criar', { planoId: id('start'), periodicidade: 'mensal' }, A.token);
    assert.notEqual(r3.j.orderNsu, ordemAnual);
    assert.equal(ipf.estado.links.at(-1).items[0].price, 3990);
    assert.equal(ipf.estado.links.at(-1).options.assured_installments, 0, 'mensal mantém as condições atuais');
  });

  await t.test('pago em 12x sem juros (comprador paga só o total): ativa 12 meses, limite segue mensal', async () => {
    const antes = Date.now();
    await pagar(ordemAnual, 'TX-ANUAL-1', 38280, { paid_amount: 38280, installments: 12 });
    const p = pedido(ordemAnual);
    assert.deepEqual([p.status, p.aplicacaoStatus, p.parcelas, p.valorPagoCentavos], ['approved', 'applied', 12, 38280]);
    const s = sub(A.id);
    assert.equal(s.periodicidade, 'anual');
    assert.equal(s.billingType, 'annual');
    assert.equal(s.valorContratadoCentavos, 38280);
    assert.equal(s.descontoCentavos, 9600);
    assert.equal(s.limiteAutorizacoes, 10);
    assert.equal(s.valorMensal, 31.90, 'MRR = equivalente mensal');
    const venc = new Date(s.planoVencimento);
    const esperado = new Date(Date.parse(s.inicioVigencia)); esperado.setUTCMonth(esperado.getUTCMonth() + 12);
    assert.ok(Math.abs(venc - esperado) < 2 * DIA && venc - antes > 364 * DIA, '12 meses');
    assert.equal(p.vigenciaFim, s.planoVencimento);
    const minha = (await api('GET', '/api/minha-assinatura', undefined, A.token)).j;
    assert.equal(minha.contrato.periodicidade, 'anual');
    assert.ok(minha.contrato.diasRestantes >= 364);
    assert.ok(Date.parse(minha.contrato.limitesRenovamEm) > Date.now());
    assert.equal(minha.limite, 10);
    // Limite mensal do Start (10), nunca 120 de uma vez. (1 já consumida no trial? não: trial não criou nenhuma.)
    let ok = 0, status;
    for (let i = 0; i < 12; i++) { status = (await api('POST', '/api/autorizacoes', undefined, A.token)).status; if (status === 200) ok++; else break; }
    assert.equal(ok, 10);
    assert.equal(status, 402);
  });

  await t.test('histórico do cliente e isolamento entre contas', async () => {
    const h = (await api('GET', '/api/pagamentos', undefined, A.token)).j;
    const aprovado = h.find(x => x.orderNsu === ordemAnual);
    assert.deepEqual([aprovado.status, aprovado.periodicidade, aprovado.parcelas, aprovado.valorCentavos], ['approved', 'anual', 12, 38280]);
    assert.equal(aprovado.checkoutUrl, null);
    assert.equal((await api('GET', '/api/pagamentos', undefined, B.token)).j.length, 0);
    assert.equal((await api('GET', `/api/pagamentos/${ordemAnual}`, undefined, B.token)).status, 404);
    assert.equal((await api('GET', '/api/pagamentos/admin/lista', undefined, A.token)).status, 403);
  });

  await t.test('mensal → anual: o anual começa no vencimento do mensal (nenhum dia perdido)', async () => {
    const m = await api('POST', '/api/pagamentos/criar', { planoId: id('pro'), periodicidade: 'mensal' }, B.token);
    await pagar(m.j.orderNsu, 'TX-B-MENSAL', 5990);
    const vencMensal = Date.parse(sub(B.id).planoVencimento);
    assert.ok(Math.abs(vencMensal - (Date.now() + 30 * DIA)) < 5 * 60000);
    const a = await api('POST', '/api/pagamentos/criar', { planoId: id('pro'), periodicidade: 'anual' }, B.token);
    assert.equal(ipf.estado.links.at(-1).items[0].price, 57480);
    await pagar(a.j.orderNsu, 'TX-B-ANUAL', 57480);
    const s = sub(B.id);
    assert.equal(Date.parse(s.inicioVigencia), vencMensal, 'começa no vencimento do mensal');
    const esperado = new Date(vencMensal); esperado.setUTCMonth(esperado.getUTCMonth() + 12);
    assert.ok(Math.abs(Date.parse(s.planoVencimento) - esperado.getTime()) < 2 * DIA);
    assert.equal(s.periodicidade, 'anual');
  });

  await t.test('Super Admin: filtro por periodicidade, dados do contrato e estorno', async () => {
    const anuais = (await api('GET', '/api/admin/subscriptions?periodicidade=anual', undefined, sa)).j;
    assert.deepEqual(anuais.map(x => x._id).sort(), [A.id, B.id].sort());
    const a = anuais.find(x => x._id === A.id);
    assert.deepEqual([a.valorOriginalCentavos, a.descontoCentavos, a.valorContratadoCentavos, a.ultimoPedido], [47880, 9600, 38280, ordemAnual]);
    assert.equal((await api('GET', '/api/admin/subscriptions?periodicidade=mensal', undefined, sa)).j.filter(x => x._id === A.id).length, 0);
    const lista = (await api('GET', `/api/pagamentos/admin/lista?imobiliariaId=${A.id}`, undefined, sa)).j;
    assert.equal(lista.find(x => x.orderNsu === ordemAnual).transactionNsu, 'TX-ANUAL-1');
    // Estorno: tira exatamente o período concedido por aquele pagamento.
    const vencB = Date.parse(sub(B.id).planoVencimento);
    const pagB = ler('pagamentos').find(p => p.transactionNsu === 'TX-B-ANUAL');
    assert.equal((await api('POST', `/api/pagamentos/admin/${pagB.orderNsu}/estorno`, undefined, B.token)).status, 403);
    const e = await api('POST', `/api/pagamentos/admin/${pagB.orderNsu}/estorno`, undefined, sa);
    assert.equal(e.status, 200, JSON.stringify(e.j));
    const concedido = Date.parse(pagB.vigenciaFim) - Date.parse(pagB.vigenciaInicio);
    assert.equal(Date.parse(sub(B.id).planoVencimento), vencB - concedido, 'volta ao vencimento do mensal');
    assert.equal(ler('pagamentos').find(p => p._id === pagB._id).status, 'refunded');
    assert.equal((await api('POST', `/api/pagamentos/admin/${pagB.orderNsu}/estorno`, undefined, sa)).status, 409, 'uma vez só');
    assert.equal((await api('GET', '/api/pagamentos', undefined, B.token)).j.find(x => x.orderNsu === pagB.orderNsu).status, 'refunded');
    assert.ok((await api('GET', `/api/admin/subscriptions/${B.id}/historico`, undefined, sa)).j.some(h => h.changedBy === 'estorno'));
  });

  await t.test('Super Admin: preço anual editável sem tocar contratos', async () => {
    const r = await api('PUT', `/api/admin/planos/${id('start')}`, { nome: 'Start', limite: 10, valorMensal: 39.90, valorAnual: 359.00, maxUsuarios: 1, ativo: true }, sa);
    assert.equal(r.status, 200);
    assert.equal((await api('GET', '/api/planos/publicos')).j.find(p => p.slug === 'start').condicoes.anual.valorCentavos, 35900);
    assert.equal(sub(A.id).valorContratadoCentavos, 38280);
    assert.equal((await api('PUT', `/api/admin/planos/${id('start')}`, { nome: 'Start', limite: 10, valorAnual: 'abc' }, sa)).status, 422);
    // Vazio desliga o anual do plano.
    await api('PUT', `/api/admin/planos/${id('start')}`, { nome: 'Start', limite: 10, valorAnual: null }, sa);
    assert.equal((await api('GET', '/api/planos/publicos')).j.find(p => p.slug === 'start').condicoes.anual, null);
    assert.equal((await api('POST', '/api/pagamentos/criar', { planoId: id('start'), periodicidade: 'anual' }, B.token)).status, 422);
  });
});

test('sem juros desligável (INFINITEPAY_PARCELAS_SEM_JUROS=0) e nunca prometido com o gateway fora do ar', { timeout: 180000 }, async (t) => {
  const ipf = await infinitepayFalsa(t);
  // Desligado por variável: taxas voltam ao comprador e a promessa some.
  const { api } = await subir(t, ipf.url, { INFINITEPAY_PARCELAS_SEM_JUROS: '0' });
  assert.equal((await api('GET', '/api/config-publica')).j.parcelasSemJuros, 0);
  const r = await api('POST', '/api/cadastro', { tipoCliente: 'imobiliaria', nome: 'Imob SJ', cnpj: '77.777.777/0001-77', creci: 'J-77', responsavel: 'R', email: 'sj@teste.invalid', senha: 'senha123', telefone: '48999999999' });
  const planos = (await api('GET', '/api/pagamentos/planos', undefined, r.j.token)).j;
  assert.ok(planos.every(p => p.parcelasSemJuros === 0));
  await api('POST', '/api/pagamentos/criar', { planoId: planos[1]._id, periodicidade: 'anual' }, r.j.token);
  assert.equal(ipf.estado.links.at(-1).options.assured_installments, 0);
  // Gateway desativado (homologação): nada a cobrar, nada prometido.
  const off = await subir(t, ipf.url, { INFINITEPAY_DESATIVADO: 'true' });
  const cfgOff = (await off.api('GET', '/api/config-publica')).j;
  assert.deepEqual([cfgOff.parcelasSemJuros, cfgOff.pagamentoDisponivel], [0, false]);
  // Preços e modalidades continuam publicados com o gateway desativado.
  assert.equal((await off.api('GET', '/api/planos/publicos')).j.find(p => p.slug === 'pro').condicoes.anual.valorCentavos, 57480);
  // Valor inválido: o servidor recusa subir (falha fechada).
  await assert.rejects(subir(t, ipf.url, { INFINITEPAY_PARCELAS_SEM_JUROS: '13' }), /servidor encerrou|INFINITEPAY/);
});
