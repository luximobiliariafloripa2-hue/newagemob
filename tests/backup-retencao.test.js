'use strict';

/**
 * Proteção dos documentos dos backups (Object Lock estendido): cada manifesto
 * só é gravado se TODOS os documentos que ele cita estiverem travados até a
 * data exigida pela série. Simulador S3 com o SDK real; só dados fictícios.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { criarDestinoS3 } = require('../src/services/backup/BackupDestinoS3');
const { restaurar } = require('../src/services/backup/BackupRestauracao');
const cripto = require('../src/services/backup/BackupCripto');
const { criarSimuladorS3 } = require('./apoio/simulador-s3');
const { CHAVE_PRIVADA, ambiente, assinarFicticia, ate } = require('./apoio/backup-ficticio');

const DIA = 86400000;
const ANTES = '2026-10-01T12:00:00.000Z'; // assinaturas fora da janela transitória
const D = '2026-11-10T15:00:00Z';
const MES_SEGUINTE = '2026-12-02T15:00:00Z'; // novo dia, semana e mês

async function cenario(t, { verificar = true, chaves } = {}) {
  const sim = await criarSimuladorS3(chaves ? { chaves } : undefined).iniciar();
  t.after(() => sim.parar());
  const amb = ambiente(t);
  const relogio = { agora: new Date(D) };
  const eventos = [];
  const destino = (extra = {}) => criarDestinoS3({
    endpoint: sim.url, regiao: 'us-west-004', bucket: sim.bucket, chaveId: 'chave-teste-id', segredo: 'segredo-ficticio',
    tentativas: 2, timeoutConexaoMs: 1000, timeoutRequisicaoMs: 3000,
    objectLock: 'GOVERNANCE', verificarRetencao: verificar, relogio: () => relogio.agora, ...extra
  });
  const d = destino();
  const orq = (op = {}) => amb.orquestrador({ destino: d, relogio: () => relogio.agora, notificar: async (e) => { eventos.push(e); }, ...op });
  return { sim, amb, relogio, d, destino, orq, eventos };
}
const travaDe = (sim, k) => Date.parse(sim.objetos.get(k).lock.ate);
const documentos = (sim) => [...sim.objetos.keys()].filter(k => k.startsWith('arquivos/'));
const manifestos = (sim) => [...sim.objetos.keys()].filter(k => k.includes('/manifestos/'));
const lerManifesto = (sim, k) => JSON.parse(cripto.decifrar(sim.objetos.get(k).corpo, CHAVE_PRIVADA, k).toString('utf8'));
const pedidosDeRetencao = (sim, desde = 0) => sim.registro.requisicoes.slice(desde).filter(q => q.consulta.includes('retention'));

test('retenção (destino): estende sem reduzir, nunca troca o modo, relê e confirma; objeto ausente e chave sem leitura', async (t) => {
  const c = await cenario(t);
  await c.d.colocar('arquivos/x.agbk', Buffer.from('x'));
  const inicial = travaDe(c.sim, 'arquivos/x.agbk');
  assert.equal(inicial, Date.parse(D) + 30 * DIA, 'trava padrão do prefixo no envio');
  const longe = new Date(Date.parse(D) + 400 * DIA);
  const r = await c.d.garantirRetencao('arquivos/x.agbk', longe);
  assert.deepEqual([r.alterado, r.confirmado], [true, true]);
  assert.equal(travaDe(c.sim, 'arquivos/x.agbk'), longe.getTime());
  // Pedido menor: nada é enviado, a trava maior fica.
  const antes = c.sim.registro.requisicoes.length;
  const r2 = await c.d.garantirRetencao('arquivos/x.agbk', new Date(Date.parse(D) + 10 * DIA));
  assert.deepEqual([r2.alterado, r2.ate.getTime()], [false, longe.getTime()]);
  assert.ok(!pedidosDeRetencao(c.sim, antes).some(q => q.metodo === 'PUT'));
  // Objeto travado em outro modo: a extensão mantém o modo dele.
  c.sim.objetos.get('arquivos/x.agbk').lock.modo = 'COMPLIANCE';
  await c.d.garantirRetencao('arquivos/x.agbk', new Date(Date.parse(D) + 500 * DIA));
  assert.equal(c.sim.objetos.get('arquivos/x.agbk').lock.modo, 'COMPLIANCE');
  // Checksum aceito por provedores S3 compatíveis: Content-MD5, nunca x-amz-checksum-*.
  for (const q of pedidosDeRetencao(c.sim).filter(q => q.metodo === 'PUT')) {
    assert.ok(q.cabecalhos['content-md5']);
    assert.ok(!Object.keys(q.cabecalhos).some(h => h.startsWith('x-amz-checksum-') || h === 'x-amz-sdk-checksum-algorithm'));
  }
  await assert.rejects(c.d.garantirRetencao('arquivos/nao-existe.agbk', longe), { codigo: 'objeto_inexistente' });
  assert.deepEqual(await c.d.lerRetencao('arquivos/x.agbk').then(x => x.modo), 'COMPLIANCE');
  // Sem Object Lock configurado: recusa.
  await assert.rejects(c.destino({ objectLock: null }).garantirRetencao('arquivos/x.agbk', longe), { codigo: 'object_lock_desligado' });
  // Chave sem readFileRetentions com verificação ligada: acesso negado (não "confirma" às cegas).
  const s = await cenario(t, { chaves: { 'chave-teste-id': 'sem-leitura-retencao' } });
  await s.d.colocar('arquivos/y.agbk', Buffer.from('y'));
  await assert.rejects(s.d.garantirRetencao('arquivos/y.agbk', longe), { codigo: 'acesso_negado' });
  assert.equal(c.sim.registro.bypass + s.sim.registro.bypass, 0);
  assert.equal(c.sim.registro.exclusoes + s.sim.registro.exclusoes, 0);
});

test('retenção: cada manifesto só é gravado com todos os documentos travados até a data exigida pela série', async (t) => {
  const c = await cenario(t);
  for (const cod of ['RET000001', 'RET000002']) await assinarFicticia(c.amb, cod, { assinadoEm: ANTES });
  const r = await c.orq().executar();
  assert.equal(r.situacao, 'integro', JSON.stringify(r));
  assert.deepEqual([...r.series].sort(), ['diario', 'horario', 'mensal', 'semanal']);
  assert.deepEqual(r.seriesNaoProtegidas, []);
  const minimoMensal = Date.parse(D) + (365 + 2) * DIA;
  assert.ok(documentos(c.sim).length >= 7);
  for (const k of documentos(c.sim)) {
    assert.equal(c.sim.objetos.get(k).lock.modo, 'GOVERNANCE');
    assert.ok(travaDe(c.sim, k) >= minimoMensal, `${k} protegido pelo prazo do mensal`);
  }
  for (const serie of ['horario', 'diario', 'semanal', 'mensal']) {
    const man = lerManifesto(c.sim, manifestos(c.sim).find(k => k.startsWith(`${serie}/`)));
    assert.equal(man.protecao.modo, 'GOVERNANCE');
    assert.equal(man.protecao.verificada, true);
    const dias = { horario: 3, diario: 35, semanal: 84, mensal: 365 }[serie];
    assert.equal(Date.parse(man.protecao.exigidaAte), Date.parse(D) + (dias + 2) * DIA);
  }
  // Documentos novos já nascem com a trava da série mais longa: nada a estender.
  assert.equal(c.sim.registro.extensoes.length, 0);
  // Próxima hora: só a horária; trava conhecida cobre tudo → nenhum pedido de retenção.
  c.relogio.agora = new Date(Date.parse(D) + 3600e3);
  const antes = c.sim.registro.requisicoes.length;
  const r2 = await c.orq().executar();
  assert.deepEqual(r2.series, ['horario']);
  assert.equal(pedidosDeRetencao(c.sim, antes).length, 0);
  assert.equal(c.sim.registro.bypass, 0);
  assert.equal(c.sim.registro.exclusoes, 0);
});

test('retenção: falha ao estender um documento — mensal não é gravado, demais séries sim; alerta; nova tentativa conclui', async (t) => {
  const c = await cenario(t);
  for (const cod of ['RET000003', 'RET000004']) await assinarFicticia(c.amb, cod, { assinadoEm: ANTES });
  assert.equal((await c.orq().executar()).situacao, 'integro');
  c.relogio.agora = new Date(MES_SEGUINTE);
  c.sim.falhar({ metodo: 'PUT', retencao: true, acao: 'erro', status: 403 });
  const orq = c.orq();
  const r = await orq.executar();
  assert.equal(r.situacao, 'integro', JSON.stringify(r));
  assert.deepEqual([...r.series].sort(), ['diario', 'horario', 'semanal']);
  assert.deepEqual(r.seriesNaoProtegidas.map(x => [x.serie, x.objetos, x.codigos]), [['mensal', 1, ['acesso_negado']]]);
  assert.ok(!r.manifestos.some(m => m.startsWith('mensal/')), 'mensal sem proteção não é gravado');
  const alerta = c.eventos.at(-1);
  assert.deepEqual([alerta.tipo, alerta.codigo, alerta.divergencias], ['falha', 'retencao_insuficiente', ['mensal:acesso_negado']]);
  const est = JSON.parse(fs.readFileSync(c.amb.arquivoEstado, 'utf8'));
  assert.equal(est.series.mensal, '2026-11', 'mensal não marcado: será tentado de novo');
  assert.equal(est.series.diario, '2026-12-02');
  // Pedidos de extensão: Content-MD5, sem checksum novo do SDK, sem bypass.
  for (const q of pedidosDeRetencao(c.sim).filter(q => q.metodo === 'PUT')) {
    assert.ok(q.cabecalhos['content-md5'] && !q.cabecalhos['x-amz-checksum-crc32'] && !q.cabecalhos['x-amz-bypass-governance-retention']);
  }
  c.relogio.agora = new Date(Date.parse(MES_SEGUINTE) + 3600e3);
  const r2 = await orq.executar();
  assert.deepEqual([...r2.series].sort(), ['horario', 'mensal']);
  assert.deepEqual(r2.seriesNaoProtegidas, []);
  for (const k of documentos(c.sim)) assert.ok(travaDe(c.sim, k) >= c.relogio.agora.getTime() + 367 * DIA, k);
  assert.equal(c.eventos.at(-1).tipo, 'sucesso');
  assert.equal(c.sim.registro.bypass, 0);
});

test('retenção: nunca reduz — trava maior preservada; estado perdido não gera falha falsa; sem leitura, nada é gravado sem proteção', async (t) => {
  const c = await cenario(t);
  await assinarFicticia(c.amb, 'RET000005', { assinadoEm: ANTES });
  assert.equal((await c.orq().executar()).situacao, 'integro');
  const alvo = documentos(c.sim)[0];
  c.sim.objetos.get(alvo).lock.ate = '2040-01-01T00:00:00.000Z'; // trava maior aplicada por fora
  c.relogio.agora = new Date(MES_SEGUINTE);
  const ext = c.sim.registro.extensoes.length;
  // Estado local perdido (arquivo de estado novo), com verificação: lê e não pede nada para a trava maior.
  const r = await c.orq({ arquivoEstado: path.join(c.amb.tmp, 'estado-novo.json') }).executar();
  assert.deepEqual(r.seriesNaoProtegidas, [], JSON.stringify(r));
  assert.equal(c.sim.objetos.get(alvo).lock.ate, '2040-01-01T00:00:00.000Z');
  assert.ok(!c.sim.registro.extensoes.slice(ext).some(e => e.chave === alvo));
  // Sem leitura (chave sem readFileRetentions): o provedor recusa o pedido menor;
  // nada é reduzido e nenhum manifesto é gravado sem proteção comprovada.
  c.relogio.agora = new Date('2027-01-05T15:00:00Z');
  const antes = manifestos(c.sim).length;
  const r2 = await c.orq({ destino: c.destino({ verificarRetencao: false }), arquivoEstado: path.join(c.amb.tmp, 'estado-sem-leitura.json') }).executar();
  assert.deepEqual([r2.situacao, r2.codigo], ['falhou', 'retencao_insuficiente']);
  assert.equal(c.sim.objetos.get(alvo).lock.ate, '2040-01-01T00:00:00.000Z');
  assert.equal(manifestos(c.sim).length, antes);
  assert.equal(c.sim.registro.bypass, 0);
});

test('retenção: documento oculto no destino — nada é gravado sem proteção, alerta, e reenvio; a verificação diária reenvia na hora', async (t) => {
  const c = await cenario(t);
  await assinarFicticia(c.amb, 'RET000006', { assinadoEm: ANTES });
  assert.equal((await c.orq().executar()).situacao, 'integro');
  const oculto = documentos(c.sim)[0];
  c.sim.ocultar(oculto);
  // Execução horária (sem verificação completa) em que a trava conhecida do
  // documento já não cobre a série: a proteção descobre que ele sumiu.
  const est = JSON.parse(fs.readFileSync(c.amb.arquivoEstado, 'utf8'));
  est.retencoes[oculto] = Date.parse(D) + DIA;
  fs.writeFileSync(c.amb.arquivoEstado, JSON.stringify(est));
  c.relogio.agora = new Date(Date.parse(D) + 3600e3);
  const orq = c.orq();
  const antes = manifestos(c.sim).length;
  const r = await orq.executar();
  assert.deepEqual([r.situacao, r.codigo], ['falhou', 'retencao_insuficiente']);
  assert.equal(manifestos(c.sim).length, antes, 'nenhum manifesto sem proteção');
  assert.equal(c.eventos.at(-1).codigo, 'retencao_insuficiente');
  // Execução seguinte: o documento sai do estado local, é relido e reenviado.
  c.relogio.agora = new Date(Date.parse(D) + 2 * 3600e3);
  const r2 = await orq.executar();
  assert.equal(r2.situacao, 'integro', JSON.stringify(r2));
  assert.deepEqual(r2.seriesNaoProtegidas, []);
  assert.ok(c.sim.objetos.has(oculto), 'documento reenviado');
  assert.ok(travaDe(c.sim, oculto) >= c.relogio.agora.getTime() + 5 * DIA);
  // Na verificação diária (novo dia), um documento oculto é reenviado na mesma execução.
  c.sim.ocultar(oculto);
  c.relogio.agora = new Date(MES_SEGUINTE);
  const r3 = await orq.executar();
  assert.deepEqual([r3.situacao, r3.seriesNaoProtegidas.length], ['integro', 0]);
  assert.ok(r3.series.includes('mensal'));
  assert.ok(travaDe(c.sim, oculto) >= c.relogio.agora.getTime() + 367 * DIA);
});

test('retenção: restaurações das 4 séries; 360 dias depois o mensal segue protegido e restaurável; documento fora de uso não é estendido', async (t) => {
  const c = await cenario(t);
  await assinarFicticia(c.amb, 'RET000007', { assinadoEm: ANTES });
  c.amb.escrever('logos/extra-ficticio.png', Buffer.from('PNG-FICTICIO-EXTRA'));
  // mtime com fração de ms pode superar o Date.now() da captura no mesmo ms
  // (arquivo seria adiado, comportamento correto): garante captura posterior.
  await new Promise(r => setTimeout(r, 25));
  const r1 = await c.orq().executar();
  assert.equal(r1.situacao, 'integro');
  const mensalD = r1.manifestos.find(m => m.startsWith('mensal/'));
  const manD = lerManifesto(c.sim, mensalD);
  const extra = manD.arquivos.find(a => a.caminho === 'logos/extra-ficticio.png').objeto;
  const travaExtra = travaDe(c.sim, extra);
  // O arquivo extra sai do storage (movido, nada é apagado).
  fs.renameSync(path.join(c.amb.STORAGE, 'logos', 'extra-ficticio.png'), path.join(c.amb.tmp, 'extra-movido.png'));
  c.relogio.agora = new Date(MES_SEGUINTE);
  const r2 = await c.orq().executar();
  assert.deepEqual(r2.seriesNaoProtegidas, []);
  assert.ok(r2.estatisticas.retencoesEstendidas > 0);
  assert.equal(travaDe(c.sim, extra), travaExtra, 'documento que saiu de uso não é estendido');
  for (const serie of ['horario', 'diario', 'semanal', 'mensal']) {
    const rel = await restaurar({ destino: c.d, chavePrivada: CHAVE_PRIVADA, chaveIndice: c.amb.chaveIndice, serie, alvo: path.join(c.amb.tmp, `rest-${serie}`) });
    assert.equal(rel.verificacao.ok, true, `${serie}: ${JSON.stringify(rel.verificacao)}`);
  }
  const agora360 = Date.parse(D) + 360 * DIA; // dentro dos 365 + 2 dias do mensal
  assert.ok(Date.parse(manD.protecao.exigidaAte) > agora360);
  for (const a of manD.arquivos) assert.ok(travaDe(c.sim, a.objeto) > agora360, `${a.caminho} ainda travado`);
  c.relogio.agora = new Date(agora360);
  const relD = await restaurar({ destino: c.d, chavePrivada: CHAVE_PRIVADA, chaveIndice: c.amb.chaveIndice, manifesto: mensalD, alvo: path.join(c.amb.tmp, 'rest-mensal-D') });
  assert.equal(relD.verificacao.ok, true);
  assert.equal(relD.arquivos, manD.arquivos.length);
});

test('retenção: interrupção durante a extensão não corrompe o estado; a execução seguinte conclui', async (t) => {
  const c = await cenario(t);
  for (const cod of ['RET000008', 'RET000009', 'RET000010']) await assinarFicticia(c.amb, cod, { assinadoEm: ANTES });
  assert.equal((await c.orq().executar()).situacao, 'integro');
  const estadoAntes = fs.readFileSync(c.amb.arquivoEstado, 'utf8');
  c.relogio.agora = new Date(MES_SEGUINTE);
  c.sim.falhar({ metodo: 'GET', retencao: true, acao: 'atraso', ms: 150, vezes: 1000 });
  const orq = c.orq();
  const desde = c.sim.registro.requisicoes.length;
  const exec = orq.executar();
  await ate(() => pedidosDeRetencao(c.sim, desde).length > 0, 10000);
  assert.equal(await orq.parar(10000), true);
  assert.equal((await exec).codigo, 'interrompido');
  assert.equal(fs.readFileSync(c.amb.arquivoEstado, 'utf8'), estadoAntes, 'estado intacto');
  c.sim.limparFalhas();
  const r = await c.orq().executar();
  assert.deepEqual(r.seriesNaoProtegidas, []);
  assert.ok(r.series.includes('mensal'));
});
