'use strict';
// M11 — Integridade de dados administrativos e prevenção de contas duplicadas.
// server.js real com DATA_DIR/STORAGE_DIR temporários; dados 100% fictícios.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { auditar } = require('../scripts/auditar-duplicidades');

const RAIZ = path.join(__dirname, '..');
const SENHA_SA = 'Sup3r-teste-123';

async function subir(t, preparar) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agemob-admin-test-'));
  const DATA = path.join(tmp, 'data');
  fs.mkdirSync(DATA, { recursive: true });
  if (preparar) preparar(DATA);
  const porta = 20000 + Math.floor(Math.random() * 20000);
  const filho = spawn(process.execPath, ['server.js'], { cwd: RAIZ, env: {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, NODE_ENV: 'development', PORT: String(porta),
    DATA_DIR: DATA, STORAGE_DIR: path.join(tmp, 'storage'), BASE_URL: `http://127.0.0.1:${porta}`,
    JWT_SECRET: 'jwt-teste-' + crypto.randomBytes(8).toString('hex'), SUPER_ADMIN_PASS: SENHA_SA,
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
    const headers = { 'x-forwarded-for': `10.40.${Math.floor(ip / 250)}.${ip++ % 250 + 1}` };
    if (corpo !== undefined) headers['content-type'] = 'application/json';
    if (token) headers.authorization = 'Bearer ' + token;
    const r = await fetch(`http://127.0.0.1:${porta}${url}`, { method: metodo, headers, body: corpo === undefined ? undefined : JSON.stringify(corpo) });
    let j = null; try { j = await r.json(); } catch {}
    return { status: r.status, j };
  };
  const ler = (nome) => { const u = {}; try { for (const l of fs.readFileSync(path.join(DATA, nome + '.db'), 'utf8').split('\n').filter(Boolean)) { const d = JSON.parse(l); if (d.$$indexCreated) continue; if (d.$$deleted) delete u[d._id]; else u[d._id] = d; } } catch {} return Object.values(u); };
  const indices = (nome) => { try { return fs.readFileSync(path.join(DATA, nome + '.db'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(d => d.$$indexCreated).map(d => d.$$indexCreated.fieldName); } catch { return []; } };
  return { api, ler, indices, DATA, saida: () => saida };
}

test('rotas administrativas: atualização parcial não apaga nem zera dados', { timeout: 120000 }, async (t) => {
  const { api, ler } = await subir(t);
  const sa = (await api('POST', '/api/auth/login', { email: 'admin@agemob.com.br', senha: SENHA_SA })).j.token;
  const planos = (await api('GET', '/api/admin/planos', undefined, sa)).j;
  const pro = planos.find(p => p.slug === 'pro');
  const c = await api('POST', '/api/admin/imobiliarias', {
    tipoCliente: 'imobiliaria', nome: 'Imobiliária Íntegra', razaoSocial: 'Imobiliária Íntegra Ltda', nomeFantasia: 'Íntegra',
    cnpj: '11.222.333/0001-81', creci: '9090-J', telefone: '(48) 3333-0000', whatsapp: '(48) 99999-0000', email: 'contato@integra.test',
    endereco: { cep: '88000-000', logradouro: 'Rua A', cidade: 'Florianópolis', estado: 'SC' },
    responsavel: { nome: 'Rita', cpf: '529.982.247-25', email: 'rita@integra.test' },
    planoId: pro._id, status: 'ativo', adminEmail: 'admin@integra.test', adminSenha: 'senha123' }, sa);
  assert.equal(c.status, 200);
  const id = c.j.imobiliaria._id;
  const atual = () => ler('imobiliarias').find(i => i._id === id);
  const original = atual();

  await t.test('PUT parcial (só corPrimaria) preserva nome, CNPJ, e-mail, CRECI e endereço', async () => {
    assert.equal((await api('PUT', `/api/admin/imobiliarias/${id}`, { corPrimaria: '#123456' }, sa)).status, 200);
    const d = atual();
    assert.equal(d.corPrimaria, '#123456');
    for (const k of ['nome', 'cnpj', 'email', 'creci', 'telefone', 'responsavel', 'status', 'ativo', 'planoId']) assert.deepEqual(d[k], original[k], k);
    assert.deepEqual(d.endereco, original.endereco);
  });
  await t.test('PUT endereco parcial mescla subcampos; nome vazio, corpo vazio e id inexistente são recusados', async () => {
    assert.equal((await api('PUT', `/api/admin/imobiliarias/${id}`, { endereco: { cidade: 'São José' } }, sa)).status, 200);
    assert.deepEqual(atual().endereco, { ...original.endereco, cidade: 'São José' });
    assert.equal((await api('PUT', `/api/admin/imobiliarias/${id}`, { nome: '  ' }, sa)).status, 422);
    assert.equal((await api('PUT', `/api/admin/imobiliarias/${id}`, {}, sa)).status, 422);
    assert.equal((await api('PUT', `/api/admin/imobiliarias/naoexiste123`, { nome: 'X' }, sa)).status, 404);
    assert.equal(atual().nome, original.nome);
  });
  await t.test('PUT continua aceitando o contrato completo', async () => {
    assert.equal((await api('PUT', `/api/admin/imobiliarias/${id}`, { nome: 'Íntegra Nova', cnpj: original.cnpj, email: 'novo@integra.test' }, sa)).status, 200);
    const d = atual();
    assert.equal(d.nome, 'Íntegra Nova'); assert.equal(d.email, 'novo@integra.test'); assert.equal(d.creci, original.creci);
  });
  await t.test('PATCH completo com só o nome preserva os demais; responsavel parcial é mesclado', async () => {
    const antes = atual();
    assert.equal((await api('PATCH', `/api/admin/imobiliarias/${id}`, { nome: 'Íntegra Patch' }, sa)).status, 200);
    const d = atual();
    assert.equal(d.nome, 'Íntegra Patch');
    for (const k of ['cnpj', 'creci', 'email', 'telefone', 'whatsapp', 'nomeFantasia', 'endereco', 'responsavel', 'status']) assert.deepEqual(d[k], antes[k], k);
    assert.equal((await api('PATCH', `/api/admin/imobiliarias/${id}`, { nome: 'Íntegra Patch', responsavel: { telefone: '(48) 91111-2222' } }, sa)).status, 200);
    assert.deepEqual(atual().responsavel, { ...antes.responsavel, telefone: '(48) 91111-2222' });
    assert.equal((await api('PATCH', `/api/admin/imobiliarias/${id}`, { cnpj: 'x' }, sa)).status, 422, 'contrato: nome obrigatório');
    assert.equal((await api('PATCH', `/api/admin/imobiliarias/naoexiste123`, { nome: 'X' }, sa)).status, 404);
    assert.equal((await api('PATCH', `/api/admin/imobiliarias/${id}`, { nome: 'Íntegra Patch', status: 'suspenso' }, sa)).status, 200);
    assert.equal(atual().status, 'suspenso');
    assert.equal(atual().creci, original.creci);
  });
  await t.test('PUT de plano parcial não zera preço nem altera usuários/ativo (nem nas assinaturas)', async () => {
    assert.equal((await api('POST', `/api/admin/subscriptions/${id}/iniciar`, { planoId: pro._id, status: 'ativo' }, sa)).status, 200);
    const assinaturaAntes = ler('subscriptions').find(s => s.imobiliariaId === id);
    assert.ok(assinaturaAntes && typeof assinaturaAntes.valorMensal === 'number', JSON.stringify(assinaturaAntes));
    assert.equal((await api('PUT', `/api/admin/planos/${pro._id}`, { nome: 'Pro', limite: 30 }, sa)).status, 200);
    const p = ler('planos').find(x => x._id === pro._id);
    assert.equal(p.valorMensal, pro.valorMensal); assert.equal(p.maxUsuarios, pro.maxUsuarios); assert.equal(p.ativo, true); assert.equal(p.limite, 30);
    const s = ler('subscriptions').find(x => x.imobiliariaId === id);
    assert.equal(s.valorMensal, assinaturaAntes.valorMensal, 'valor da assinatura preservado');
    // Corpo completo do painel: mesmo resultado de antes
    assert.equal((await api('PUT', `/api/admin/planos/${pro._id}`, { nome: 'Pro', limite: 25, valorMensal: 49.9, maxUsuarios: 2, ativo: true }, sa)).status, 200);
    const p2 = ler('planos').find(x => x._id === pro._id);
    assert.deepEqual([p2.limite, p2.valorMensal, p2.maxUsuarios, p2.ativo], [25, 49.9, 2, true]);
    assert.equal((await api('PUT', `/api/admin/planos/naoexiste123`, { nome: 'X', limite: 1 }, sa)).status, 404);
  });
  await t.test('PUT de pacote parcial preserva campos; quantidade inválida recusada', async () => {
    const pac = (await api('GET', '/api/admin/pacotes', undefined, sa)).j[0];
    assert.equal((await api('PUT', `/api/admin/pacotes/${pac._id}`, { valor: 99.9 }, sa)).status, 200);
    const d = ler('pacotes').find(x => x._id === pac._id);
    assert.equal(d.valor, 99.9); assert.equal(d.nome, pac.nome); assert.equal(d.quantidade, pac.quantidade); assert.equal(d.ativo, pac.ativo);
    assert.equal((await api('PUT', `/api/admin/pacotes/${pac._id}`, { quantidade: 'abc' }, sa)).status, 422);
  });
  await t.test('Super Admin: e-mail de acesso duplicado é recusado e não deixa tenant órfão', async () => {
    const antes = ler('imobiliarias').length;
    const r = await api('POST', '/api/admin/imobiliarias', { tipoCliente: 'corretor', nome: 'Corretor Dup', cpf: '111.444.777-35', email: 'x@dup.test', adminEmail: 'ADMIN@integra.test', adminSenha: 'senha123' }, sa);
    assert.equal(r.status, 422);
    assert.equal(ler('imobiliarias').length, antes);
    assert.equal(ler('usuarios').filter(u => u.email === 'admin@integra.test').length, 1);
  });
});

test('contas duplicadas: concorrência, índice único e auditoria somente leitura', { timeout: 120000 }, async (t) => {
  const { api, ler, indices, DATA } = await subir(t);
  await t.test('índices únicos criados (usuarios.email, identidades.chave e identidades.usuarioProvedor)', async () => {
    await new Promise(r => setTimeout(r, 300));
    await api('POST', '/api/cadastro', { tipoCliente: 'corretor', nome: 'Gatilho', cpf: '1', responsavel: 'Gatilho', email: 'gatilho@teste.test', senha: 'senha123' });
    assert.ok(indices('usuarios').includes('email'));
    assert.deepEqual(indices('identidades').sort(), ['chave', 'usuarioProvedor']);
  });
  await t.test('10 cadastros simultâneos com o mesmo e-mail (variações de caixa) → uma única conta', async () => {
    const corpos = Array.from({ length: 10 }, (_, i) => ({ tipoCliente: i % 2 ? 'corretor' : 'imobiliaria', nome: 'Paralelo ' + i, cpf: '390.533.447-05', cnpj: '22.333.444/0001-05', responsavel: 'P' + i,
      email: i % 3 === 0 ? 'Paralelo@Teste.test' : ' paralelo@teste.test ', senha: 'senha123', telefone: '48999999999' }));
    const rs = await Promise.all(corpos.map(c => api('POST', '/api/cadastro', c)));
    assert.equal(rs.filter(r => r.status === 200).length, 1, JSON.stringify(rs.map(r => r.status)));
    assert.ok(rs.filter(r => r.status !== 200).every(r => r.status === 422 && r.j.erro === 'E-mail ja cadastrado.'));
    assert.equal(ler('usuarios').filter(u => u.email === 'paralelo@teste.test').length, 1);
    assert.equal(ler('imobiliarias').filter(i => /^Paralelo /.test(i.nome)).length, 1, 'sem tenants órfãos');
  });
  await t.test('corretores simultâneos com o mesmo e-mail na equipe → um único usuário', async () => {
    // Mesmo fluxo do painel do Super Admin: cliente criado já no plano Prime + uma assinatura.
    const sa = (await api('POST', '/api/auth/login', { email: 'admin@agemob.com.br', senha: SENHA_SA })).j.token;
    const prime = (await api('GET', '/api/admin/planos', undefined, sa)).j.find(p => p.slug === 'prime');
    const cli = await api('POST', '/api/admin/imobiliarias', { tipoCliente: 'imobiliaria', nome: 'Equipe', cnpj: '55.666.777/0001-00', email: 'contato@equipe.test', planoId: prime._id, status: 'ativo', adminEmail: 'dona@equipe.test', adminSenha: 'senha123' }, sa);
    assert.equal(cli.status, 200);
    assert.equal((await api('POST', `/api/admin/subscriptions/${cli.j.imobiliaria._id}/iniciar`, { planoId: prime._id, status: 'ativo' }, sa)).status, 200);
    const dona = (await api('POST', '/api/auth/login', { email: 'dona@equipe.test', senha: 'senha123' })).j.token;
    const rs = await Promise.all(Array.from({ length: 6 }, () => api('POST', '/api/corretores', { nome: 'Membro', email: 'membro@equipe.test', senha: 'senha123' }, dona)));
    assert.equal(rs.filter(r => r.status === 200).length, 1, JSON.stringify(rs.map(r => [r.status, r.j && r.j.erro])));
    assert.equal(ler('usuarios').filter(u => u.email === 'membro@equipe.test').length, 1);
  });
  await t.test('auditoria somente leitura: sem duplicidade depois dos cadastros simultâneos', async () => {
    const r = auditar(DATA);
    assert.equal(r.temDuplicidade, false, JSON.stringify(r.usuariosEmailDuplicado));
    assert.equal(r.bloqueiamIndiceUnicoEmail, false);
  });
});

test('dados com duplicidade antiga: servidor sobe, avisa, não cria mais duplicatas e a auditoria aponta', { timeout: 120000 }, async (t) => {
  const agora = new Date().toISOString();
  const linhas = [
    { _id: 'dupA', nome: 'Conta A', email: 'antiga@dup.test', senha: null, role: 'admin', imobiliariaId: 'imobA', ativo: true, criadoEm: agora },
    { _id: 'dupB', nome: 'Conta B', email: 'antiga@dup.test', senha: null, role: 'admin', imobiliariaId: 'imobB', ativo: true, criadoEm: agora }
  ];
  let DATA_PREP;
  const { api, ler, indices, saida, DATA } = await subir(t, (data) => {
    DATA_PREP = data;
    fs.writeFileSync(path.join(data, 'usuarios.db'), linhas.map(l => JSON.stringify(l)).join('\n') + '\n');
  });
  await new Promise(r => setTimeout(r, 500));
  assert.match(saida(), /indice unico de usuarios\.email nao criado \(uniqueViolated\)/);
  assert.ok(!saida().includes('antiga@dup.test'), 'aviso sem e-mail');
  assert.ok(!indices('usuarios').includes('email'));
  assert.equal((await api('GET', '/api/health')).status, 200);
  const r = await api('POST', '/api/cadastro', { tipoCliente: 'corretor', nome: 'Terceira', cpf: '1', responsavel: 'Terceira', email: 'antiga@dup.test', senha: 'senha123' });
  assert.equal(r.status, 422);
  assert.equal(ler('usuarios').filter(u => u.email === 'antiga@dup.test').length, 2, 'existentes intactos, nenhuma nova');
  const antes = fs.readFileSync(path.join(DATA, 'usuarios.db'), 'utf8');
  const rel = auditar(DATA);
  assert.equal(fs.readFileSync(path.join(DATA, 'usuarios.db'), 'utf8'), antes, 'auditoria não escreve');
  assert.equal(rel.bloqueiamIndiceUnicoEmail, true);
  assert.deepEqual(rel.usuariosEmailDuplicado[0].ids.sort(), ['dupA', 'dupB']);
  assert.equal(rel.usuariosEmailDuplicado[0].email, 'an***@dup.test');
  assert.ok(DATA_PREP);
});
