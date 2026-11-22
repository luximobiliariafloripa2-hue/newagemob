'use strict';

/**
 * Restauração integral a partir de um manifesto.
 *
 * Nunca grava sobre dados existentes: o alvo precisa estar vazio ou não
 * existir. Monta alvo/data (coleções .db), alvo/storage (arquivos) e
 * alvo/confianca (chaves públicas dos Dossiês, raízes TSA e relatório).
 *
 * Cada objeto é autenticado (AES-GCM com o nome lógico no AAD) e cada
 * conteúdo é conferido contra o sha256 do manifesto. Caminhos do manifesto
 * são validados para não escaparem do alvo. Ao final, o resultado é
 * verificado: o NeDB carrega cada coleção sem nenhuma linha corrompida e o
 * plano de integridade (banco ↔ arquivos ↔ Dossiês) é refeito sobre os
 * arquivos restaurados.
 */

const fs = require('fs');
const path = require('path');
const { decifrar, sha256, manifestoAutentico, nomeObjetoArquivo } = require('./BackupCripto');
const { criarPlano, incorporarHashesDossie, conferirConteudo, normalizar } = require('./BackupIntegridade');
const { lerCapturaSerializada } = require('./BackupCaptura');

const RE_ARQUIVO_DB = /^[a-z0-9_]+\.db$/i;
// O manifesto é decifrado ANTES da checagem do HMAC: um manifesto forjado (por
// quem tem a chave pública) não pode virar bomba de descompressão.
const MAX_MANIFESTO_DESCOMPRIMIDO = 256 * 1024 * 1024;
// O banco só é aberto DEPOIS do HMAC do manifesto (e conferido pelo sha256 dele).
const MAX_BANCO_DESCOMPRIMIDO = Math.min(require('buffer').constants.MAX_LENGTH, 4 * 1024 * 1024 * 1024 - 1);

class ErroRestauracao extends Error {
  constructor(codigo, detalhe) { super(codigo); this.codigo = codigo; this.detalhe = detalhe; this.name = 'ErroRestauracao'; }
}

async function listarManifestos(destino, serie) {
  const prefixos = serie ? [`${serie}/manifestos/`] : ['horario/manifestos/', 'diario/manifestos/', 'semanal/manifestos/', 'mensal/manifestos/'];
  const todas = [];
  for (const p of prefixos) {
    try { todas.push(...await destino.listar(p)); }
    catch (e) { throw new ErroRestauracao(e && e.codigo ? `destino_${e.codigo}` : 'destino_indisponivel'); }
  }
  // Nome começa pelo instante ISO → ordenar pelo nome do arquivo ordena no tempo.
  return todas.sort((a, b) => path.posix.basename(a).localeCompare(path.posix.basename(b)));
}

async function abrir(destino, chave, chavePrivada, opcoes) {
  let obj;
  try { obj = await destino.obter(chave); } catch (e) {
    // Falha de acesso ao destino (credencial, rede) não é "objeto ausente".
    if (e && e.codigo && e.codigo !== 'objeto_inexistente') throw new ErroRestauracao(`destino_${e.codigo}`, chave);
    throw new ErroRestauracao('objeto_ausente', chave);
  }
  try { return decifrar(obj, chavePrivada, chave, opcoes); }
  catch (e) { throw new ErroRestauracao(e.codigo || 'autenticacao_falhou', chave); }
}

function alvoVazio(alvo) {
  if (!fs.existsSync(alvo)) return true;
  return fs.statSync(alvo).isDirectory() && fs.readdirSync(alvo).length === 0;
}

function contido(base, rel) {
  const n = normalizar(rel);
  if (!n) return null;
  const abs = path.resolve(base, ...n.split('/'));
  return abs.startsWith(path.resolve(base) + path.sep) ? abs : null;
}

async function restaurar({ destino, chavePrivada, chaveIndice, manifesto = 'ultimo', serie, alvo, aoProgresso = () => {} }) {
  if (!Buffer.isBuffer(chaveIndice) || chaveIndice.length < 32) throw new ErroRestauracao('chave_indice_ausente');
  if (!alvoVazio(alvo)) throw new ErroRestauracao('alvo_nao_vazio');

  let chaveManifesto = manifesto;
  if (manifesto === 'ultimo') {
    const lista = await listarManifestos(destino, serie);
    if (!lista.length) throw new ErroRestauracao('nenhum_manifesto');
    chaveManifesto = lista[lista.length - 1];
  }
  let man;
  try { man = JSON.parse((await abrir(destino, chaveManifesto, chavePrivada, { maxDescomprimido: MAX_MANIFESTO_DESCOMPRIMIDO })).toString('utf8')); }
  catch (e) { if (e instanceof ErroRestauracao) throw e; throw new ErroRestauracao('manifesto_ilegivel'); }
  if (!man || man.versao !== 1 || !man.banco || !Array.isArray(man.arquivos)) throw new ErroRestauracao('manifesto_formato_invalido');
  // Manifesto forjado por quem tem só a chave pública e escrita no bucket.
  if (!manifestoAutentico(chaveIndice, chaveManifesto, man)) throw new ErroRestauracao('manifesto_nao_autentico');
  if (!String(man.banco.objeto).startsWith(man.serie + '/banco/')) throw new ErroRestauracao('manifesto_formato_invalido');

  const dirData = path.join(alvo, 'data');
  const dirStorage = path.join(alvo, 'storage');
  const dirConf = path.join(alvo, 'confianca');
  fs.mkdirSync(dirData, { recursive: true });
  fs.mkdirSync(dirStorage, { recursive: true });
  fs.mkdirSync(dirConf, { recursive: true });

  // Banco
  if (man.banco.formato !== 'agemob-linhas-v1') throw new ErroRestauracao('banco_formato_nao_suportado');
  const bancoBuf = await abrir(destino, man.banco.objeto, chavePrivada, { maxDescomprimido: MAX_BANCO_DESCOMPRIMIDO });
  if (sha256(bancoBuf) !== man.banco.sha256) throw new ErroRestauracao('banco_sha256_divergente');
  let lidas;
  try { lidas = lerCapturaSerializada(bancoBuf); } catch { throw new ErroRestauracao('banco_formato_invalido'); }
  const colecoes = {};
  const esperadas = Object.entries(man.banco.colecoes);
  if (lidas.length !== esperadas.length) throw new ErroRestauracao('banco_colecoes_divergentes');
  for (const [nome, meta] of esperadas) {
    const c = lidas.find(x => x.nome === nome);
    if (!c || c.arquivo !== meta.arquivo || !RE_ARQUIVO_DB.test(meta.arquivo || '')) throw new ErroRestauracao('colecao_invalida', nome);
    if (sha256(c.texto) !== meta.sha256 || c.sha256 !== meta.sha256 || c.total !== meta.total) throw new ErroRestauracao('colecao_sha256_divergente', nome);
    fs.writeFileSync(path.join(dirData, meta.arquivo), c.texto, { flag: 'wx' });
    colecoes[nome] = c.texto;
  }
  aoProgresso({ etapa: 'banco', colecoes: Object.keys(colecoes).length });

  // Arquivos
  let restaurados = 0;
  for (const a of man.arquivos) {
    const abs = contido(dirStorage, a.caminho);
    if (!abs) throw new ErroRestauracao('caminho_invalido_no_manifesto', a.caminho);
    if (a.objeto !== nomeObjetoArquivo(chaveIndice, a.sha256)) throw new ErroRestauracao('objeto_nao_corresponde', a.caminho);
    const conteudo = await abrir(destino, a.objeto, chavePrivada);
    if (sha256(conteudo) !== a.sha256) throw new ErroRestauracao('arquivo_sha256_divergente', a.caminho);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, conteudo, { flag: 'wx' });
    if (a.mtimeMs) { const t = new Date(a.mtimeMs); fs.utimesSync(abs, t, t); }
    restaurados++;
    if (restaurados % 200 === 0) aoProgresso({ etapa: 'arquivos', restaurados, total: man.arquivos.length });
  }

  // Pacote de confiança (material público)
  const conf = man.confianca || {};
  const pems = new Map();
  for (const c of conf.chavesDossie || []) if (c.pem) pems.set(c.keyId, c.pem.trim());
  for (const o of conf.chavesObservadasNosDossies || []) if (o.confiavel && !pems.has(o.keyId)) pems.set(o.keyId, o.chavePublicaPem.trim());
  if (pems.size) fs.writeFileSync(path.join(dirConf, 'dossie-chaves-publicas.pem'), [...pems.values()].join('\n') + '\n');
  if (conf.tsaRaizesPem) fs.writeFileSync(path.join(dirConf, 'tsa-raizes.pem'), conf.tsaRaizesPem);

  const verificacao = await verificarRestauracao({ dirData, dirStorage, colecoes });
  const relatorio = {
    manifesto: chaveManifesto, id: man.id, serie: man.serie, situacaoNoBackup: man.situacao,
    capturadoEm: man.capturadoEm, colecoes: Object.keys(colecoes).length, arquivos: restaurados,
    pendenciasNoBackup: man.pendencias || [], divergenciasNoBackup: man.divergencias || [],
    chavesDossieNaoConfiaveis: (conf.chavesObservadasNosDossies || []).filter(o => !o.confiavel).map(o => o.keyId),
    verificacao
  };
  fs.writeFileSync(path.join(dirConf, 'relatorio-restauracao.json'), JSON.stringify(relatorio, null, 2));
  return relatorio;
}

/** Verificação independente do conteúdo restaurado. */
async function verificarRestauracao({ dirData, dirStorage, colecoes }) {
  const Datastore = require('nedb-promises');
  const nedb = {};
  for (const arq of fs.readdirSync(dirData).filter(f => RE_ARQUIVO_DB.test(f))) {
    try {
      const ds = Datastore.create({ filename: path.join(dirData, arq), corruptAlertThreshold: 0 });
      await ds.load();
      nedb[arq] = 'ok';
    } catch { nedb[arq] = 'falhou'; }
  }
  const docs = (nome) => (colecoes[nome] ? colecoes[nome].toString('utf8') : '').split('\n').filter(Boolean).map(l => JSON.parse(l));
  const plano = criarPlano({ autorizacoes: docs('autorizacoes'), imobiliarias: docs('imobiliarias'), agora: Number.MAX_SAFE_INTEGER });
  const ler = (rel) => { const abs = contido(dirStorage, rel); try { return abs ? fs.readFileSync(abs) : null; } catch { return null; } };
  for (const d of plano.dossies) {
    const buf = ler(`${d.dir}/hashes.json`);
    if (buf) incorporarHashesDossie(plano, d, buf);
  }
  let conferidos = 0;
  for (const [caminho] of plano.esperados) {
    const buf = ler(caminho);
    if (!buf) { plano.divergencias.push({ codigo: 'arquivo_referenciado_ausente', caminho }); continue; }
    const r = conferirConteudo(plano, caminho, buf, sha256(buf));
    if (r.divergencia) plano.divergencias.push(r.divergencia);
    conferidos++;
  }
  const nedbOk = Object.values(nedb).every(v => v === 'ok');
  return { nedb, nedbOk, referenciasConferidas: conferidos, divergencias: plano.divergencias, ok: nedbOk && plano.divergencias.length === 0 };
}

module.exports = { restaurar, listarManifestos, verificarRestauracao, ErroRestauracao };
