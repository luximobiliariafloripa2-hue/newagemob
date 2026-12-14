'use strict';
/**
 * Equipe da imobiliária (aba Corretores) e limites de usuários dos planos.
 *  - Start 1 usuário (sem corretores adicionais); Pro 6 (1 gestor + 5
 *    corretores); Prime 11 (1 gestor + 10 corretores). O gestor conta.
 *  - Bloqueio ao atingir o limite, também com cadastros simultâneos.
 *  - Desativação mantém a vaga; remoção lógica libera a vaga e preserva o registro.
 *  - Isolamento entre tenants, trial e corretor autônomo.
 *  - Migração: contas existentes mantêm o limite contratado; o novo limite
 *    vale para novas contratações e renovações.
 * Servidor isolado (DATA_DIR temporário). Sem cobrança real.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const RAIZ = path.join(__dirname, '..');
const SENHA_SA = 'Sup3r-teste-123';

// Sobe o servidor sobre uma pasta de dados (nova ou existente) e devolve
// api/ler/parar. A pasta temporária é removida ao fim do teste.
async function subir(t, opc = {}) {
  let tmp = opc.tmp;
  if (!tmp) { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agemob-equipe-test-')); t.after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} }); }
  const DATA = path.join(tmp, 'data');
  fs.mkdirSync(DATA, { recursive: true });
  const porta = 20000 + Math.floor(Math.random() * 20000);
  const filho = spawn(process.execPath, ['server.js'], { cwd: RAIZ, env: {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, NODE_ENV: 'development', PORT: String(porta),
    DATA_DIR: DATA, STORAGE_DIR: path.join(tmp, 'storage'), BASE_URL: `http://127.0.0.1:${porta}`,
    JWT_SECRET: 'jwt-teste-' + crypto.randomBytes(8).toString('hex'), SUPER_ADMIN_PASS: SENHA_SA,
    BREVO_API_KEY: '', BREVO_SENDER: '',
    DOSSIE_SIGNING_PRIVATE_KEY: crypto.generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }) } });
  let saida = '', encerrado = false;
  const parar = () => new Promise(ok => { if (encerrado) return ok(); filho.once('exit', () => ok()); filho.kill(); });
  t.after(parar);
  await new Promise((ok, falha) => {
    const tempo = setTimeout(() => falha(new Error('servidor não subiu: ' + saida)), 60000);
    filho.stdout.on('data', d => { saida += d; if (saida.includes('rodando')) { clearTimeout(tempo); ok(); } });
    filho.stderr.on('data', d => { saida += d; });
    filho.on('exit', () => { encerrado = true; falha(new Error('servidor encerrou: ' + saida)); });
  });
  let ip = 1;
  const api = async (metodo, url, corpo, token) => {
    const headers = { 'x-forwarded-for': `10.93.${Math.floor(ip / 250) % 250}.${ip++ % 250 + 1}` };
    if (corpo !== undefined) headers['content-type'] = 'application/json';
    if (token) headers.authorization = 'Bearer ' + token;
    const r = await fetch(`http://127.0.0.1:${porta}${url}`, { method: metodo, headers, body: corpo === undefined ? undefined : JSON.stringify(corpo) });
    let j = null; try { j = await r.json(); } catch {}
    return { status: r.status, j };
  };
  const ler = (nome) => { const u = {}; try { for (const l of fs.readFileSync(path.join(DATA, nome + '.db'), 'utf8').split('\n').filter(Boolean)) { const d = JSON.parse(l); if (d.$$indexCreated) continue; if (d.$$deleted) delete u[d._id]; else u[d._id] = d; } } catch {} return Object.values(u); };
  return { api, ler, parar, tmp, DATA, saida: () => saida };
}

let seq = 10;
async function clientePago(api, sa, slug, sufixo) {
  const plano = (await api('GET', '/api/admin/planos', undefined, sa)).j.find(p => p.slug === slug);
  const n = seq++;
  const cli = await api('POST', '/api/admin/imobiliarias', { tipoCliente: 'imobiliaria', nome: 'Equipe ' + sufixo, cnpj: `55.666.${100 + n}/0001-${n}`, creci: `${n}-J`,
    email: 'contato@' + sufixo + '.test', planoId: plano._id, status: 'ativo', adminEmail: 'dona@' + sufixo + '.test', adminSenha: 'senha123' }, sa);
  assert.equal(cli.status, 200, JSON.stringify(cli.j));
  assert.equal((await api('POST', `/api/admin/subscriptions/${cli.j.imobiliaria._id}/iniciar`, { planoId: plano._id, status: 'ativo' }, sa)).status, 200);
  const dona = (await api('POST', '/api/auth/login', { email: 'dona@' + sufixo + '.test', senha: 'senha123' })).j.token;
  return { dona, id: cli.j.imobiliaria._id };
}
const novo = (api, tk, email, extra = {}) => api('POST', '/api/corretores', { nome: 'Corretor ' + email, email, senha: 'senha123', ...extra }, tk);
const equipe = async (api, tk) => (await api('GET', '/api/corretores', undefined, tk)).j;

test('equipe: limites Start 1, Pro 6, Prime 11; bloqueio, remoção, isolamento e acesso', { timeout: 240000 }, async (t) => {
  const { api, ler } = await subir(t);
  const sa = (await api('POST', '/api/auth/login', { email: 'admin@agemob.com.br', senha: SENHA_SA })).j.token;

  await t.test('cadastro dos planos: Start 1, Pro 6, Prime 11 usuários (gestor incluído)', async () => {
    const pub = (await api('GET', '/api/planos/publicos')).j;
    assert.deepEqual(pub.map(p => [p.slug, p.maxUsuarios]), [['start', 1], ['pro', 6], ['prime', 11]]);
    const adm = (await api('GET', '/api/admin/planos', undefined, sa)).j;
    assert.deepEqual(['start', 'pro', 'prime'].map(s => adm.find(p => p.slug === s).maxUsuarios), [1, 6, 11]);
    // Preços e limites mensais de autorizações inalterados.
    assert.deepEqual(pub.map(p => [p.slug, p.valorMensal, p.limite]), [['start', 39.90, 10], ['pro', 59.90, 25], ['prime', 79.90, 40]]);
  });

  await t.test('Prime: gestor + 10 corretores; o 11º corretor é bloqueado com aviso claro', async () => {
    const { dona, id } = await clientePago(api, sa, 'prime', 'prime');
    assert.equal(ler('imobiliarias').find(i => i._id === id).maxUsuarios, 11, 'limite contratado gravado na conta');
    let l = await equipe(api, dona);
    assert.deepEqual([l.corretores.length, l.usuarios.usados, l.usuarios.limite, l.usuarios.podeAdicionar], [0, 1, 11, true]);
    assert.deepEqual(l.usuarios.corretores, { ocupadas: 0, limite: 10, disponiveis: 10 });
    for (let i = 1; i <= 10; i++) assert.equal((await novo(api, dona, `c${i}@prime.test`, { telefone: '48999990000', creci: '123-F' })).status, 200, `corretor ${i}`);
    const r = await novo(api, dona, 'c11@prime.test');
    assert.equal(r.status, 403);
    assert.equal(r.j.codigo, 'LIMITE_USUARIOS');
    assert.match(r.j.erro, /Limite de usuários do plano atingido \(11 de 11\)/);
    assert.match(r.j.erro, /upgrade/);
    l = await equipe(api, dona);
    assert.deepEqual([l.corretores.length, l.usuarios.usados, l.usuarios.podeAdicionar, l.usuarios.codigo], [10, 11, false, 'LIMITE_USUARIOS']);
    assert.deepEqual(l.usuarios.corretores, { ocupadas: 10, limite: 10, disponiveis: 0 });
    const c1 = l.corretores.find(c => c.email === 'c1@prime.test');
    for (const k of ['nome', 'email', 'telefone', 'creci', 'ativo', 'criadoEm']) assert.ok(c1[k] !== undefined, k);
    assert.equal(c1.senha, undefined, 'sem hash de senha na listagem');
  });

  await t.test('Pro: gestor + 5 corretores; cadastros simultâneos não ultrapassam o limite', async () => {
    const { dona } = await clientePago(api, sa, 'pro', 'pro');
    assert.deepEqual((await equipe(api, dona)).usuarios.corretores, { ocupadas: 0, limite: 5, disponiveis: 5 });
    const rs = await Promise.all(Array.from({ length: 12 }, (_, i) => novo(api, dona, `p${i}@pro.test`)));
    assert.equal(rs.filter(r => r.status === 200).length, 5, JSON.stringify(rs.map(r => r.status)));
    assert.ok(rs.filter(r => r.status !== 200).every(r => r.status === 403 && r.j.codigo === 'LIMITE_USUARIOS'));
    const l = await equipe(api, dona);
    assert.deepEqual([l.usuarios.usados, l.usuarios.limite, l.corretores.length], [6, 6, 5]);
  });

  await t.test('Start: 1 usuário (o gestor), sem corretores adicionais; a conta continua operando', async () => {
    const { dona } = await clientePago(api, sa, 'start', 'start');
    const l = await equipe(api, dona);
    assert.deepEqual([l.usuarios.usados, l.usuarios.limite, l.usuarios.podeAdicionar, l.usuarios.codigo], [1, 1, false, 'LIMITE_USUARIOS']);
    assert.deepEqual(l.usuarios.corretores, { ocupadas: 0, limite: 0, disponiveis: 0 });
    assert.equal((await novo(api, dona, 'x@start.test')).status, 403);
    assert.equal((await api('GET', '/api/autorizacoes', undefined, dona)).status, 200, 'conta Start não é restringida além do limite de usuários');
  });

  await t.test('desativar mantém a vaga e corta o acesso; remover libera a vaga e o e-mail', async () => {
    const { dona } = await clientePago(api, sa, 'pro', 'pro2');
    for (let i = 1; i <= 4; i++) assert.equal((await novo(api, dona, `m${i}@pro2.test`)).status, 200);
    const c = (await novo(api, dona, 'ana@pro2.test')).j.corretor;
    let tkAna = (await api('POST', '/api/auth/login', { email: 'ana@pro2.test', senha: 'senha123' })).j.token;
    assert.equal((await api('GET', '/api/autorizacoes', undefined, tkAna)).status, 200);
    // Desativada: continua ocupando a vaga e perde o acesso na hora.
    assert.equal((await api('PATCH', `/api/corretores/${c._id}/status`, { ativo: false }, dona)).status, 200);
    assert.equal((await api('GET', '/api/autorizacoes', undefined, tkAna)).status, 401);
    assert.equal((await equipe(api, dona)).usuarios.podeAdicionar, false);
    assert.equal((await api('PATCH', `/api/corretores/${c._id}/status`, { ativo: true }, dona)).status, 200);
    tkAna = (await api('POST', '/api/auth/login', { email: 'ana@pro2.test', senha: 'senha123' })).j.token;
    // Removida: some da lista, libera a vaga, encerra o acesso e não pode ser reativada.
    assert.equal((await api('DELETE', `/api/corretores/${c._id}`, undefined, dona)).status, 200);
    assert.equal((await api('GET', '/api/autorizacoes', undefined, tkAna)).status, 401);
    assert.equal((await api('POST', '/api/auth/login', { email: 'ana@pro2.test', senha: 'senha123' })).status, 401);
    const l = await equipe(api, dona);
    assert.deepEqual([l.corretores.length, l.usuarios.usados, l.usuarios.podeAdicionar], [4, 5, true]);
    assert.deepEqual(l.usuarios.corretores, { ocupadas: 4, limite: 5, disponiveis: 1 });
    assert.equal((await api('PATCH', `/api/corretores/${c._id}/status`, { ativo: true }, dona)).status, 404);
    assert.equal((await api('PATCH', `/api/corretores/${c._id}`, { nome: 'X' }, dona)).status, 404);
    assert.equal((await api('DELETE', `/api/corretores/${c._id}`, undefined, dona)).status, 404);
    // Registro preservado para histórico/auditoria.
    const reg = ler('usuarios').find(u => u._id === c._id);
    assert.deepEqual([reg.removido, reg.ativo, reg.emailRemovido, reg.email], [true, false, 'ana@pro2.test', undefined]);
    // O mesmo e-mail pode ser cadastrado de novo.
    assert.equal((await novo(api, dona, 'ana@pro2.test')).status, 200);
  });

  await t.test('isolamento: outra imobiliária não vê nem remove corretores alheios; corretor não gerencia equipe', async () => {
    const A = await clientePago(api, sa, 'prime', 'iso-a');
    const B = await clientePago(api, sa, 'prime', 'iso-b');
    const c = (await novo(api, A.dona, 'x@iso-a.test')).j.corretor;
    assert.equal((await api('DELETE', `/api/corretores/${c._id}`, undefined, B.dona)).status, 404);
    assert.equal((await equipe(api, B.dona)).corretores.length, 0);
    const tkC = (await api('POST', '/api/auth/login', { email: 'x@iso-a.test', senha: 'senha123' })).j.token;
    assert.equal((await api('GET', '/api/corretores', undefined, tkC)).status, 403);
    assert.equal((await api('DELETE', `/api/corretores/${c._id}`, undefined, tkC)).status, 403);
    assert.equal(ler('usuarios').find(u => u._id === c._id).ativo, true);
  });

  await t.test('trial e corretor autônomo: não cadastram corretores, com motivo informado', async () => {
    const cad = await api('POST', '/api/cadastro', { tipoCliente: 'imobiliaria', nome: 'Trial Imob', cnpj: '12.345.678/0001-90', creci: '1-J', responsavel: 'T', email: 'dona@trial.test', senha: 'senha123', telefone: '48999990000' });
    assert.equal(cad.status, 200, JSON.stringify(cad.j));
    const tk = (await api('POST', '/api/auth/login', { email: 'dona@trial.test', senha: 'senha123' })).j.token;
    const l = await equipe(api, tk);
    assert.deepEqual([l.usuarios.trial, l.usuarios.limite, l.usuarios.podeAdicionar], [true, 1, false]);
    assert.equal((await novo(api, tk, 'z@trial.test')).status, 403);
    const aut = await api('POST', '/api/cadastro', { tipoCliente: 'corretor', nome: 'Autônomo', cpf: '529.982.247-25', creci: '2-F', responsavel: 'Autônomo', email: 'auto@trial.test', senha: 'senha123', telefone: '48999990001' });
    assert.equal(aut.status, 200, JSON.stringify(aut.j));
    const tkA = (await api('POST', '/api/auth/login', { email: 'auto@trial.test', senha: 'senha123' })).j.token;
    const la = await equipe(api, tkA);
    assert.equal(la.usuarios.podeAdicionar, false);
    assert.match(la.usuarios.motivo, /Corretor autônomo/);
    assert.equal((await novo(api, tkA, 'y@trial.test')).status, 403);
  });
});

test('migração dos limites de usuários: contratos existentes preservados; novas contratações com o novo limite', { timeout: 180000 }, async (t) => {
  // 1) Base "antiga": planos com Pro 2 e Prime personalizado (7), conta Pro sem limite próprio gravado.
  const s1 = await subir(t);
  const sa1 = (await s1.api('POST', '/api/auth/login', { email: 'admin@agemob.com.br', senha: SENHA_SA })).j.token;
  const antiga = await clientePago(s1.api, sa1, 'pro', 'antiga');
  await s1.parar();
  const anexar = (nome, docs) => fs.appendFileSync(path.join(s1.DATA, nome + '.db'), docs.map(d => JSON.stringify(d)).join('\n') + '\n');
  const planos = s1.ler('planos');
  const pro = planos.find(p => p.slug === 'pro'), prime = planos.find(p => p.slug === 'prime');
  anexar('planos', [{ ...pro, maxUsuarios: 2 }, { ...prime, maxUsuarios: 7 }]);
  const imob = s1.ler('imobiliarias').find(i => i._id === antiga.id);
  const { maxUsuarios: _x, ...semLimite } = imob;
  anexar('imobiliarias', [semLimite]);
  const marcador = s1.ler('config').find(c => c._key === 'limites_usuarios_planos');
  anexar('config', [{ $$deleted: true, _id: marcador._id }]);

  // 2) Sobe de novo: a migração roda uma vez.
  const s2 = await subir(t, { tmp: s1.tmp });
  const sa = (await s2.api('POST', '/api/auth/login', { email: 'admin@agemob.com.br', senha: SENHA_SA })).j.token;
  const adm = (await s2.api('GET', '/api/admin/planos', undefined, sa)).j;
  assert.equal(adm.find(p => p.slug === 'pro').maxUsuarios, 6, 'Pro atualizado (tinha o limite anterior)');
  assert.equal(adm.find(p => p.slug === 'prime').maxUsuarios, 7, 'valor personalizado pelo Super Admin preservado');
  assert.equal(s2.ler('imobiliarias').find(i => i._id === antiga.id).maxUsuarios, 2, 'conta existente mantém o limite contratado');
  const dona = (await s2.api('POST', '/api/auth/login', { email: 'dona@antiga.test', senha: 'senha123' })).j.token;
  let l = await equipe(s2.api, dona);
  assert.deepEqual([l.usuarios.limite, l.usuarios.corretores.limite], [2, 1]);
  assert.equal((await novo(s2.api, dona, 'a1@antiga.test')).status, 200);
  assert.equal((await novo(s2.api, dona, 'a2@antiga.test')).status, 403, 'contrato antigo: 1 gestor + 1 corretor');
  // Nova contratação no Pro: novo limite.
  const nova = await clientePago(s2.api, sa, 'pro', 'nova');
  assert.equal((await equipe(s2.api, nova.dona)).usuarios.limite, 6);
  // Nova contratação/renovação da conta antiga: passa a valer o novo limite.
  assert.equal((await s2.api('POST', `/api/admin/subscriptions/${antiga.id}/iniciar`, { planoId: pro._id, status: 'ativo' }, sa)).status, 200);
  l = await equipe(s2.api, dona);
  assert.deepEqual([l.usuarios.limite, l.usuarios.podeAdicionar], [6, true]);
  assert.equal(s2.ler('logs').filter(x => /Limites de usuários 2026-12-usuarios-v1/.test(x.mensagem || '')).length, 1, 'migração registrada uma vez');
});
