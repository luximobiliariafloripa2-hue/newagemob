'use strict';

/**
 * Backup (Etapa 4B) — testes isolados dos componentes.
 * Só dados fictícios, chaves geradas no próprio teste e pastas temporárias.
 * Nenhum acesso a dados reais, ao Render ou a serviços externos.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const Datastore = require('nedb-promises');

const { criarOperacoesCriticas, ErroPortaEncerrada } = require('../src/services/backup/OperacoesCriticas');
const { criarOrquestrador, marcadoresDeSerie } = require('../src/services/backup/BackupOrquestrador');
const { criarDestinoSistemaArquivos } = require('../src/services/backup/BackupDestino');
const { capturarReferencias, documentosDaCaptura } = require('../src/services/backup/BackupCaptura');
const cripto = require('../src/services/backup/BackupCripto');
const { restaurar, listarManifestos } = require('../src/services/backup/BackupRestauracao');
const { configurarBackup } = require('../src/services/backup');

const { SENHA, sha, esperar, ate, PAR, CHAVE_PUBLICA, CHAVE_PRIVADA, ED_PEM, ED_KEYID, ambiente, assinarFicticia, arquivosDoDestino } = require('./apoio/backup-ficticio');

// ─────────────────────────────────────────────────────────────────────────

test('backup completo: banco e arquivos cifrados, manifesto íntegro, restauração integral', async (t) => {
  const amb = ambiente(t);
  await amb.db.imobiliarias.insert({ _id: 'tenantFicticio01', nome: 'Imobiliária Ficta', logoArquivo: 'logo-ficticia.png', criadoEm: new Date('2026-01-02T03:04:05Z') });
  amb.escrever('marcas/tenantFicticio01/logo-ficticia.png', Buffer.from('PNG-LOGO-FICTICIA'));
  await assinarFicticia(amb, 'AAA111111');
  await assinarFicticia(amb, 'BBB222222');
  await amb.db.pagamentos.insert({ pedidoId: 'p1', status: 'approved' });
  amb.escrever('temporarios/lixo.bin', Buffer.from('temporario'));
  amb.escrever('assinados/meio-gravado.pdf.ab12.tmp', Buffer.from('%PDF-parcial'));

  const r = await amb.orquestrador().executar();
  assert.equal(r.situacao, 'integro', JSON.stringify(r));
  assert.deepEqual(r.series, ['horario', 'diario', 'semanal', 'mensal']);
  assert.equal(r.estatisticas.colecoes, 4);
  assert.equal(r.estatisticas.arquivos, 1 + 2 * 7); // logo + (evidência, pdf, 5 do Dossiê) × 2
  assert.equal(amb.eventos.at(-1).tipo, 'sucesso');

  const rel = await amb.restaurarEm('restaurado');
  assert.equal(rel.verificacao.ok, true, JSON.stringify(rel.verificacao));
  assert.equal(rel.arquivos, 15);
  const alvo = path.join(amb.tmp, 'restaurado');
  for (const f of ['AAA111111.pdf', 'BBB222222.pdf']) {
    assert.equal(sha(fs.readFileSync(path.join(alvo, 'storage', 'assinados', f))), sha(fs.readFileSync(path.join(amb.STORAGE, 'assinados', f))));
  }
  assert.ok(!fs.existsSync(path.join(alvo, 'storage', 'temporarios')), 'temporarios excluído');
  assert.ok(!fs.existsSync(path.join(alvo, 'storage', 'assinados', 'meio-gravado.pdf.ab12.tmp')), '.tmp excluído');
  // O banco restaurado carrega no NeDB e tem os mesmos documentos (inclusive datas).
  const imobs = await Datastore.create({ filename: path.join(alvo, 'data', 'imobiliarias.db'), autoload: true }).find({});
  assert.equal(imobs.length, 1);
  assert.ok(imobs[0].criadoEm instanceof Date && imobs[0].criadoEm.toISOString() === '2026-01-02T03:04:05.000Z');
  assert.equal((await Datastore.create({ filename: path.join(alvo, 'data', 'autorizacoes.db'), autoload: true }).find({})).length, 2);
  // Pacote de confiança: chave pública histórica preservada.
  assert.equal(fs.readFileSync(path.join(alvo, 'confianca', 'dossie-chaves-publicas.pem'), 'utf8').trim(), ED_PEM.trim());
});

test('backup criptografado: nenhum conteúdo, nome ou caminho em claro no destino', async (t) => {
  const amb = ambiente(t);
  await assinarFicticia(amb, 'CCC333333');
  await amb.orquestrador().executar();
  const marcadores = ['Pessoa Ficta', '000.000.001-91', 'PNG-FICTICIO', 'autorizacao ficticia', 'CCC333333', 'tenantFicticio01', 'hashDadosAutorizacao'];
  const arquivos = arquivosDoDestino(amb.DESTINO);
  assert.ok(arquivos.length > 5);
  for (const a of arquivos) {
    const conteudo = fs.readFileSync(a).toString('latin1');
    for (const m of marcadores) assert.ok(!conteudo.includes(m) && !a.includes(m), `"${m}" exposto em ${path.basename(a)}`);
  }
  // O servidor só tem a chave pública: o estado local não guarda segredo algum.
  const estado = fs.readFileSync(amb.arquivoEstado, 'utf8');
  assert.ok(!estado.includes('PRIVATE') && !estado.includes(amb.chaveIndice.toString('hex')));
});

test('backup incremental: nada é reenviado sem mudança; arquivo novo é o único enviado', async (t) => {
  const amb = ambiente(t);
  await assinarFicticia(amb, 'DDD444444');
  const orq = amb.orquestrador();
  const r1 = await orq.executar();
  assert.equal(r1.estatisticas.enviados, 7);
  const r2 = await orq.executar();
  assert.equal(r2.situacao, 'integro');
  assert.deepEqual(r2.series, ['horario']);
  assert.equal(r2.verificacaoCompleta, false);
  assert.equal(r2.estatisticas.lidos, 0);
  assert.equal(r2.estatisticas.enviados, 0);
  await assinarFicticia(amb, 'EEE555555');
  const r3 = await orq.executar();
  // timeline, custódia e metadata fictícios são idênticos aos da 1ª: conteúdo
  // endereçado não reenvia o que já existe (deduplicação).
  assert.equal(r3.estatisticas.enviados, 4);
  assert.equal(r3.estatisticas.lidos, 7);
  // O manifesto horário mais recente restaura as duas autorizações.
  const rel = await amb.restaurarEm('rest', { serie: 'horario' });
  assert.equal(rel.verificacao.ok, true);
  assert.equal(rel.arquivos, 14);
});

test('operações simultâneas: nenhuma captura pega uma assinatura pela metade', async (t) => {
  const amb = ambiente(t);
  // Controle: SEM a trava, a fotografia pode pegar o estado intermediário.
  const semTrava = assinarFicticia(amb, 'CTRL00000', { pausa: 40 });
  await ate(() => fs.existsSync(path.join(amb.DATA, 'autorizacoes.db')) && fs.readFileSync(path.join(amb.DATA, 'autorizacoes.db'), 'utf8').includes('CTRL00000'));
  const crua = documentosDaCaptura(capturarReferencias(amb.db), 'autorizacoes').find(a => a.codigo === 'CTRL00000');
  assert.ok(crua && !crua.dossiePath, 'sem trava a captura vê autorização sem Dossiê');
  await semTrava;

  // COM a trava: 24 assinaturas concorrentes e backups disparados no meio.
  const orq = amb.orquestrador();
  const assinaturas = [];
  for (let i = 0; i < 24; i++) {
    assinaturas.push((async () => {
      await esperar(i * 7);
      await amb.operacoes.executar('assinatura', () => assinarFicticia(amb, `SIM${String(i).padStart(6, '0')}`, { pausa: 5 + (i % 4) * 5 }));
    })());
  }
  const resultados = [];
  for (let k = 0; k < 4; k++) { await esperar(30); resultados.push(await orq.executar()); }
  await Promise.all(assinaturas);
  resultados.push(await orq.executar());
  for (const r of resultados) {
    assert.notEqual(r.situacao, 'falhou', JSON.stringify(r));
    assert.equal(r.situacao, 'integro', 'nenhum estado transitório nem divergência');
  }
  // Cada manifesto horário restaura um estado coerente (banco ↔ arquivos).
  const manifestos = await listarManifestos(amb.destino, 'horario');
  assert.equal(manifestos.length, resultados.length);
  for (const [i, m] of manifestos.entries()) {
    const rel = await amb.restaurarEm(`r${i}`, { manifesto: m });
    assert.equal(rel.verificacao.ok, true, `manifesto ${i}: ${JSON.stringify(rel.verificacao.divergencias)}`);
  }
});

test('trava: reentrância, liberação no fim da resposta (não no "close") e drenagem expirada', async (t) => {
  const op = criarOperacoesCriticas();
  // Reentrância: operação dentro de operação não trava com a porta fechando.
  let porta;
  await op.executar('externa', async () => {
    const fechando = op.fecharParaCaptura(2000);
    await op.executar('interna', async () => {}); // não pode bloquear
    porta = fechando;
  });
  const p = await porta; assert.equal(p.ok, true); p.reabrir();

  // Drenagem expirada: operação travada → porta reabre e quem esperava segue.
  let soltar;
  const presa = op.executar('presa', () => new Promise(r => { soltar = r; }));
  const tentativa = await op.fecharParaCaptura(100);
  assert.equal(tentativa.ok, false);
  tentativa.reabrir();
  await op.executar('nova', async () => {}); // não fica bloqueada
  soltar(); await presa;

  // HTTP: cliente desconecta, mas a concessão só é liberada no res.end().
  const app = express();
  app.use(op.middleware());
  let liberarHandler;
  app.post('/x', async (_req, res) => { await new Promise(r => { liberarHandler = r; }); res.json({ ok: true }); });
  app.get('/y', (_req, res) => res.json({ ok: true }));
  const srv = http.createServer(app).listen(0);
  t.after(() => srv.close());
  const url = `http://127.0.0.1:${srv.address().port}`;
  await fetch(url + '/y');
  assert.equal(op.estado().ativas, 0, 'GET não é operação crítica');
  const ctrl = new AbortController();
  fetch(url + '/x', { method: 'POST', signal: ctrl.signal }).catch(() => {});
  await ate(() => op.estado().ativas === 1 && liberarHandler);
  ctrl.abort();
  await esperar(150);
  assert.equal(op.estado().ativas, 1, 'desconexão do cliente não libera a concessão');
  liberarHandler();
  await ate(() => op.estado().ativas === 0);
});

test('desligamento seguro: espera a operação ativa e recusa novas com 503', async (t) => {
  const op = criarOperacoesCriticas();
  let terminou = false;
  const ativa = op.executar('assinatura', async () => { await esperar(120); terminou = true; });
  const limpo = await op.encerrar(2000);
  assert.equal(limpo, true); assert.equal(terminou, true);
  await assert.rejects(op.executar('nova', async () => {}), ErroPortaEncerrada);
  await ativa;
  const app = express(); app.use(op.middleware()); app.post('/x', (_q, r) => r.json({ ok: true }));
  const srv = http.createServer(app).listen(0); t.after(() => srv.close());
  const r = await fetch(`http://127.0.0.1:${srv.address().port}/x`, { method: 'POST' });
  assert.equal(r.status, 503);
});

test('assinatura interrompida: recente aborta e repete; antiga vira pendência registrada', async (t) => {
  const amb = ambiente(t);
  await assinarFicticia(amb, 'INT000001', { comPdf: false }); // agora, sem PDF
  const orq = amb.orquestrador();
  const r1 = await orq.executar();
  assert.equal(r1.situacao, 'falhou'); assert.equal(r1.codigo, 'estado_transitorio');
  assert.equal(amb.eventos.length, 0, 'falha transitória isolada não gera alerta');
  assert.equal((await amb.destino.listar('')).filter(k => k.includes('/manifestos/')).length, 0, 'nenhum manifesto concluído');
  // Duas falhas seguidas a mais → alerta.
  await orq.executar(); await orq.executar();
  assert.equal(amb.eventos.at(-1).tipo, 'falha'); assert.equal(amb.eventos.at(-1).codigo, 'estado_transitorio');

  const amb2 = ambiente(t);
  await assinarFicticia(amb2, 'INT000002', { comDossie: false, assinadoEm: new Date(Date.now() - 3600e3).toISOString() });
  const r2 = await amb2.orquestrador().executar();
  assert.equal(r2.situacao, 'com_pendencias');
  assert.deepEqual(r2.pendencias.map(p => p.codigo), ['assinada_incompleta']);
  assert.equal((await amb2.restaurarEm('rest')).verificacao.ok, true);
});

test('arquivo incompleto ou parcialmente gravado: backup marcado divergente, nunca íntegro', async (t) => {
  const amb = ambiente(t);
  // PDF sem %%EOF (gravação interrompida) numa autorização antiga sem Dossiê.
  await assinarFicticia(amb, 'INC000001', { comDossie: false, pdfTruncado: true, assinadoEm: new Date(Date.now() - 3600e3).toISOString() });
  // Evidência gravada pela metade: conteúdo não bate com o sha256 do banco.
  await assinarFicticia(amb, 'INC000002');
  const ev = path.join(amb.STORAGE, 'tenants', 'tenantFicticio01', 'incoming', 'INC000002', 'assinatura', 'assinatura.png');
  fs.writeFileSync(ev, fs.readFileSync(ev).subarray(0, 20));
  // Componente do Dossiê ausente.
  fs.unlinkSync(path.join(amb.STORAGE, 'dossies', '2026', '11', 'INC000002', 'timeline.json'));

  const r = await amb.orquestrador().executar();
  assert.equal(r.situacao, 'divergente');
  const codigos = r.divergencias.map(d => d.codigo).sort();
  assert.deepEqual(codigos, ['arquivo_referenciado_ausente', 'conteudo_divergente', 'pdf_incompleto']);
  assert.equal(amb.eventos.at(-1).tipo, 'falha'); assert.equal(amb.eventos.at(-1).codigo, 'integridade_divergente');
  // Os marcadores de série não avançam: a próxima execução volta a gravar o diário.
  const estado = JSON.parse(fs.readFileSync(amb.arquivoEstado, 'utf8'));
  assert.equal(estado.series.diario, undefined);
  // A restauração aponta as mesmas divergências.
  const rel = await amb.restaurarEm('rest');
  assert.equal(rel.situacaoNoBackup, 'divergente');
  assert.equal(rel.verificacao.ok, false);
});

test('arquivo alterado entre o inventário e a leitura: execução repetida, nada concluído', async (t) => {
  const amb = ambiente(t);
  await assinarFicticia(amb, 'INS000001');
  const alvo = path.join(amb.STORAGE, 'assinados', 'INS000001.pdf');
  const r = await amb.orquestrador({ ganchos: { aposInventario: async () => fs.appendFileSync(alvo, ' ') } }).executar();
  assert.equal(r.situacao, 'falhou'); assert.equal(r.codigo, 'arquivo_instavel');
  assert.ok(!fs.existsSync(amb.arquivoEstado));
});

test('arquivo sem referência criado depois da captura fica para o próximo backup', async (t) => {
  const amb = ambiente(t);
  await assinarFicticia(amb, 'ADI000001');
  // Simula uma operação NOVA gravando (ainda pela metade) logo após a captura.
  const r = await amb.orquestrador({ ganchos: { aposInventario: async () => {} } }).executar();
  assert.equal(r.estatisticas.adiados, 0);
  const orq = amb.orquestrador({
    ganchos: { aposInventario: async () => {} }
  });
  const capturaAntes = Date.now();
  await new Promise(res => setTimeout(res, 5));
  amb.escrever('assinados/NOVO00001.pdf', Buffer.from('%PDF-1.4 gravacao em andamento'));
  const futuro = new Date(capturaAntes + 60000);
  fs.utimesSync(path.join(amb.STORAGE, 'assinados', 'NOVO00001.pdf'), futuro, futuro);
  const r2 = await orq.executar();
  assert.equal(r2.situacao, 'integro');
  assert.equal(r2.estatisticas.adiados, 1, 'arquivo de estado posterior não entra neste backup');
  const rel = await amb.restaurarEm('rest');
  assert.ok(!fs.existsSync(path.join(amb.tmp, 'rest', 'storage', 'assinados', 'NOVO00001.pdf')));
  assert.equal(rel.verificacao.ok, true);
});

test('captura: só referências sob a trava; banco grande serializado em fatias e restaurado idêntico', async (t) => {
  const amb = ambiente(t);
  const lote = Array.from({ length: 6000 }, (_, i) => ({ tipo: 'info', mensagem: `log ficticio ${i} com "aspas", \\ barra e quebra\nde linha #FIM falso`, quando: new Date(1700000000000 + i) }));
  await amb.db.logs.insert(lote);
  const t0 = process.hrtime.bigint();
  const refs = capturarReferencias(amb.db);
  const msCaptura = Number(process.hrtime.bigint() - t0) / 1e6;
  assert.ok(msCaptura < 200, `captura de referências rápida (${msCaptura.toFixed(1)} ms)`);
  const r = await amb.orquestrador().executar();
  assert.equal(r.situacao, 'integro');
  assert.ok(r.estatisticas.bancoComprimidoBytes < r.estatisticas.bancoBytes / 3, 'banco comprimido');
  await amb.restaurarEm('rest');
  const restaurados = await Datastore.create({ filename: path.join(amb.tmp, 'rest', 'data', 'logs.db'), autoload: true }).find({});
  assert.equal(restaurados.length, 6000);
  const p = restaurados.find(d => d.mensagem.startsWith('log ficticio 5999 '));
  assert.equal(p.mensagem, lote[5999].mensagem, 'aspas, barras, quebras e "#FIM" preservados');
  assert.ok(p.quando instanceof Date && p.quando.getTime() === 1700000005999);
  assert.ok(refs.colecoes.find(c => c.nome === 'logs').docs.length === 6000);
});

test('falha de gravação do estado local: execução falha e alerta', async (t) => {
  const amb = ambiente(t);
  await assinarFicticia(amb, 'GRV000001');
  fs.mkdirSync(amb.arquivoEstado, { recursive: true }); // caminho ocupado por uma pasta
  const r = await amb.orquestrador().executar();
  assert.equal(r.situacao, 'falhou'); assert.equal(r.codigo, 'estado_nao_gravado');
  assert.equal(amb.eventos.at(-1).codigo, 'estado_nao_gravado');
});

test('falha de envio e recuperação após interrupção: objetos reaproveitados, restauração íntegra', async (t) => {
  const amb = ambiente(t);
  for (let i = 0; i < 3; i++) await assinarFicticia(amb, `ENV00000${i}`);
  let envios = 0;
  const instavel = { ...amb.destino, async colocar(k, b) { if (++envios === 9) throw new Error('rede caiu'); return amb.destino.colocar(k, b); } };
  const r1 = await amb.orquestrador({ destino: instavel }).executar();
  assert.equal(r1.situacao, 'falhou'); assert.equal(r1.codigo, 'envio_falhou');
  assert.equal(amb.eventos.at(-1).codigo, 'envio_falhou', 'falha de envio alerta na hora');
  assert.ok(!fs.existsSync(amb.arquivoEstado), 'estado não avança sem manifesto');
  assert.equal((await listarManifestos(amb.destino)).length, 0);

  // Interrupção (desligamento) no meio de uma execução.
  const lento = { ...amb.destino, async colocar(k, b) { await esperar(15); return amb.destino.colocar(k, b); } };
  const orqLento = amb.orquestrador({ destino: lento });
  const emCurso = orqLento.executar();
  await esperar(40);
  assert.equal(await orqLento.parar(5000), true);
  assert.equal((await emCurso).codigo, 'interrompido');

  // Execução seguinte conclui e reaproveita o que já foi enviado.
  const r3 = await amb.orquestrador().executar();
  assert.equal(r3.situacao, 'integro');
  assert.ok(r3.estatisticas.enviados < 21, `reaproveitou objetos (${r3.estatisticas.enviados} novos de 21)`);
  assert.equal((await amb.restaurarEm('rest')).verificacao.ok, true);
});

test('chave incorreta, senha errada e chave privada em claro são recusadas', async (t) => {
  const amb = ambiente(t);
  await assinarFicticia(amb, 'KEY000001');
  await amb.orquestrador().executar();
  const outro = cripto.gerarParDeChaves('outra-senha-ficticia-456');
  const outraPrivada = cripto.carregarChavePrivada(outro.chavePrivadaPemCifrada, 'outra-senha-ficticia-456');
  await assert.rejects(amb.restaurarEm('r1', { chavePrivada: outraPrivada }), { codigo: 'chave_incorreta' });
  assert.throws(() => cripto.carregarChavePrivada(PAR.chavePrivadaPemCifrada, 'senha-errada'), { codigo: 'senha_ou_chave_privada_invalida' });
  const emClaro = crypto.generateKeyPairSync('x25519').privateKey.export({ type: 'pkcs8', format: 'pem' });
  assert.throws(() => cripto.carregarChavePrivada(emClaro, ''), { codigo: 'chave_privada_nao_cifrada' });
  await assert.rejects(amb.restaurarEm('r2', { chaveIndice: crypto.randomBytes(32) }), { codigo: 'manifesto_nao_autentico' });
  // Alvo com dados nunca é sobrescrito.
  fs.mkdirSync(path.join(amb.tmp, 'ocupado')); fs.writeFileSync(path.join(amb.tmp, 'ocupado', 'x'), 'x');
  await assert.rejects(amb.restaurarEm('ocupado'), { codigo: 'alvo_nao_vazio' });
});

test('alteração maliciosa: objeto adulterado, objetos trocados, manifesto forjado e arquivo local alterado', async (t) => {
  const amb = ambiente(t);
  await assinarFicticia(amb, 'MAL000001');
  let dia = new Date('2026-11-20T15:00:00Z');
  const orq = amb.orquestrador({ relogio: () => dia });
  assert.equal((await orq.executar()).situacao, 'integro');
  const objetos = (await amb.destino.listar('arquivos/')).map(k => path.join(amb.DESTINO, ...k.split('/')));

  // (a) um byte adulterado no bucket → autenticação falha.
  const original = fs.readFileSync(objetos[0]);
  const adulterado = Buffer.from(original); adulterado[adulterado.length - 40] ^= 0xff;
  fs.writeFileSync(objetos[0], adulterado);
  await assert.rejects(amb.restaurarEm('a'), { codigo: 'autenticacao_falhou' });
  fs.writeFileSync(objetos[0], original);

  // (b) dois objetos trocados de lugar → nome lógico (AAD) não confere.
  const b0 = fs.readFileSync(objetos[0]), b1 = fs.readFileSync(objetos[1]);
  fs.writeFileSync(objetos[0], b1); fs.writeFileSync(objetos[1], b0);
  await assert.rejects(amb.restaurarEm('b'), { codigo: 'nome_logico_divergente' });
  fs.writeFileSync(objetos[0], b0); fs.writeFileSync(objetos[1], b1);

  // (c) manifesto forjado por quem tem só a chave pública (path traversal).
  const forjado = { versao: 1, id: 'x', serie: 'horario', banco: { objeto: 'horario/banco/x', colecoes: {} }, arquivos: [{ caminho: '../../fora.txt', objeto: 'arquivos/x', sha256: 'a'.repeat(64) }] };
  const chave = 'horario/manifestos/9999-forjado.agbk';
  await amb.destino.colocar(chave, cripto.cifrar(Buffer.from(JSON.stringify(forjado)), CHAVE_PUBLICA, chave));
  await assert.rejects(amb.restaurarEm('c', { serie: 'horario' }), { codigo: 'manifesto_nao_autentico' });
  assert.ok(!fs.existsSync(path.join(amb.tmp, 'fora.txt')));

  // (d) arquivo local adulterado preservando tamanho e mtime: a verificação
  // completa diária (dia seguinte) detecta pelo sha256 do banco.
  const pdf = path.join(amb.STORAGE, 'assinados', 'MAL000001.pdf');
  const st = fs.statSync(pdf);
  const conteudo = fs.readFileSync(pdf); conteudo[20] = conteudo[20] === 0x41 ? 0x42 : 0x41;
  fs.writeFileSync(pdf, conteudo); fs.utimesSync(pdf, st.atime, st.mtime);
  dia = new Date('2026-11-20T16:00:00Z');
  const horario = await orq.executar();
  assert.equal(horario.verificacaoCompleta, false, 'execução horária confia no stat (limitação documentada)');
  dia = new Date('2026-11-21T15:00:00Z');
  const diario = await orq.executar();
  assert.equal(diario.verificacaoCompleta, true);
  assert.equal(diario.situacao, 'divergente');
  assert.deepEqual(diario.divergencias.map(d => d.codigo), ['conteudo_divergente']);
});

test('pacote de confiança: chave de Dossiê fora da lista confiável vira pendência', async (t) => {
  const amb = ambiente(t);
  await assinarFicticia(amb, 'CHV000001', { chaveDossie: 'desconhecida' });
  const r = await amb.orquestrador().executar();
  assert.equal(r.situacao, 'com_pendencias');
  assert.deepEqual(r.pendencias.map(p => p.codigo), ['chave_dossie_nao_confiavel']);
  const rel = await amb.restaurarEm('rest');
  assert.equal(rel.chavesDossieNaoConfiaveis.length, 1);
});

test('séries de retenção: diário, semanal e mensal na primeira execução do período (fuso de Brasília)', () => {
  // 02:30 UTC de 01/12 ainda é 30/11 em Brasília.
  assert.deepEqual(marcadoresDeSerie(new Date('2026-12-01T02:30:00Z'), 'America/Sao_Paulo'), { dia: '2026-11-30', semana: '2026-W49', mes: '2026-11' });
  assert.deepEqual(marcadoresDeSerie(new Date('2027-01-01T12:00:00Z'), 'America/Sao_Paulo'), { dia: '2027-01-01', semana: '2026-W53', mes: '2027-01' });
});

test('configuração: desativado por padrão, recusas seguras e nunca derruba o servidor', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agemob-backup-cfg-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const storageBase = path.join(tmp, 'storage');
  const base = { db: {}, storageBase };
  const desligado = configurarBackup({ ...base, env: {} });
  assert.equal(desligado.ativo, false); assert.equal(desligado.erroConfiguracao, null);
  let chamou = false; desligado.middleware({}, {}, () => { chamou = true; }); assert.ok(chamou);

  const valido = {
    BACKUP_ATIVO: 'true', BACKUP_DESTINO: 'sistema_arquivos', BACKUP_DESTINO_DIR: path.join(tmp, 'destino'),
    BACKUP_CHAVE_PUBLICA: PAR.chavePublicaPem.replace(/\n/g, '\\n'), BACKUP_CHAVE_INDICE: crypto.randomBytes(32).toString('hex')
  };
  const erros = (env) => { const c = configurarBackup({ ...base, env }); return c.ativo ? null : c.erroConfiguracao; };
  const original = console.error; console.error = () => {};
  try {
    assert.equal(erros({ ...valido, NODE_ENV: 'production' }), 'destino_local_proibido_em_producao');
    assert.equal(erros({ ...valido, BACKUP_DESTINO: 'ftp' }), 'destino_nao_suportado');
    assert.equal(erros({ ...valido, BACKUP_DESTINO: 's3' }), 'BACKUP_S3_ENDPOINT_ausente');
    assert.equal(erros({ ...valido, BACKUP_DESTINO_DIR: path.join(storageBase, 'x') }), 'destino_dentro_do_storage');
    assert.equal(erros({ ...valido, BACKUP_CHAVE_INDICE: 'curta' }), 'BACKUP_CHAVE_INDICE_invalida');
    assert.equal(erros({ ...valido, BACKUP_CHAVE_PUBLICA: ED_PEM }), 'chave_publica_algoritmo_invalido');
    assert.equal(erros({ ...valido, BACKUP_HEARTBEAT_URL: 'http://inseguro.invalid' }), 'BACKUP_HEARTBEAT_URL_invalida');
  } finally { console.error = original; }
  const ok = configurarBackup({ ...base, env: valido });
  assert.equal(ok.ativo, true);
});
