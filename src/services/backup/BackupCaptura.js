'use strict';

/**
 * Captura do estado.
 *
 * capturarReferencias — ÚNICA etapa feita com a porta das operações críticas
 * fechada, e síncrona (nenhum await): copia as REFERÊNCIAS dos documentos de
 * todas as coleções. É uma fotografia válida porque o NeDB (@seald-io/nedb)
 * nunca altera no lugar um documento guardado: update grava uma cópia nova
 * (model.modify → deepCopy) e troca a referência no índice; insert guarda
 * uma cópia; find devolve cópias. Custo: só ponteiros (milissegundos), em
 * vez de serializar tudo com o atendimento parado.
 *
 * serializarCaptura — depois de reabrir a porta: serializa em fatias,
 * cedendo o event loop entre elas, e entrega os bytes a quem escreve (o
 * orquestrador manda direto para um gzip assíncrono), sem montar o banco
 * inteiro em memória. Formato (texto, linha a linha):
 *     #COLECAO {"nome":…,"arquivo":…}
 *     <um documento NeDB por linha>
 *     #FIM {"total":…,"sha256":…}
 * Documentos são JSON de uma linha (quebras escapadas), então uma linha
 * começando com "#" nunca é documento.
 *
 * inventariarArquivos — também fora da porta: lista (stat) o STORAGE_DIR.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PASTAS_EXCLUIDAS = new Set(['temporarios', 'backups']);
const RE_ARQUIVO_EXCLUIDO = /(\.tmp|\.parcial|~)$/i;
const ceder = () => new Promise(r => setImmediate(r));

function serializarDoc(doc) {
  return JSON.stringify(doc, function (k, v) {
    if (v === undefined) return undefined;
    if (v === null) return null;
    const original = this[k];
    if (original instanceof Date) return { $$date: original.getTime() };
    return v;
  });
}

function datastoreOriginal(ds) {
  const original = ds && ds.__original ? ds.__original : ds;
  if (!original || typeof original.getAllData !== 'function') throw new Error('colecao_sem_getAllData');
  return original;
}

/** Síncrona por contrato. Não introduzir await aqui. */
function capturarReferencias(db) {
  const capturadoEmMs = Date.now();
  const colecoes = Object.keys(db).sort().map((nome) => {
    const original = datastoreOriginal(db[nome]);
    return { nome, arquivo: original.filename ? path.basename(original.filename) : `${nome}.db`, docs: original.getAllData() };
  });
  return { capturadoEm: new Date(capturadoEmMs).toISOString(), capturadoEmMs, colecoes };
}

/** Documentos (referências, somente leitura) de uma coleção capturada. */
function documentosDaCaptura(captura, nome) {
  const c = captura.colecoes.find(x => x.nome === nome);
  return c ? c.docs : [];
}

/**
 * @param escrever async (Buffer) => void
 * @returns { colecoes: { nome: { arquivo, total, sha256, bytes } }, sha256, bytes }
 */
async function serializarCaptura(captura, escrever, { fatia = 1000, verificarAborto = () => {} } = {}) {
  const geral = crypto.createHash('sha256');
  let bytesTotal = 0;
  const emitir = async (buf) => { geral.update(buf); bytesTotal += buf.length; await escrever(buf); };
  const meta = {};
  for (const c of captura.colecoes) {
    verificarAborto();
    await emitir(Buffer.from(`#COLECAO ${JSON.stringify({ nome: c.nome, arquivo: c.arquivo })}\n`, 'utf8'));
    const hash = crypto.createHash('sha256');
    let bytes = 0;
    for (let i = 0; i < c.docs.length; i += fatia) {
      const buf = Buffer.from(c.docs.slice(i, i + fatia).map(serializarDoc).join('\n') + '\n', 'utf8');
      hash.update(buf); bytes += buf.length;
      await emitir(buf);
      await ceder();
      verificarAborto();
    }
    const sha256 = hash.digest('hex');
    meta[c.nome] = { arquivo: c.arquivo, total: c.docs.length, sha256, bytes };
    await emitir(Buffer.from(`#FIM ${JSON.stringify({ total: c.docs.length, sha256 })}\n`, 'utf8'));
  }
  return { colecoes: meta, sha256: geral.digest('hex'), bytes: bytesTotal };
}

/** Lê o formato de serializarCaptura sem converter o banco inteiro em string. */
function lerCapturaSerializada(buf) {
  const colecoes = [];
  let pos = 0;
  while (pos < buf.length) {
    const fimCab = buf.indexOf(10, pos);
    if (fimCab < 0) throw new Error('banco_formato_invalido');
    const linha = buf.toString('utf8', pos, fimCab);
    if (!linha.startsWith('#COLECAO ')) throw new Error('banco_formato_invalido');
    const cab = JSON.parse(linha.slice(9));
    // A próxima linha que começa com "#FIM " (documentos nunca contêm \n cru).
    const marca = buf.indexOf('\n#FIM ', fimCab);
    if (marca < 0) throw new Error('banco_formato_invalido');
    const texto = buf.subarray(fimCab + 1, marca + 1);
    const fimRodape = buf.indexOf(10, marca + 1);
    const rodape = JSON.parse(buf.toString('utf8', marca + 6, fimRodape < 0 ? buf.length : fimRodape));
    colecoes.push({ nome: cab.nome, arquivo: cab.arquivo, texto, total: rodape.total, sha256: rodape.sha256 });
    pos = fimRodape < 0 ? buf.length : fimRodape + 1;
  }
  return colecoes;
}

/** Lista os arquivos (só stat), cedendo o event loop. */
async function inventariarArquivos(storageBase) {
  const base = path.resolve(storageBase);
  const arquivos = new Map();
  const ignorados = [];
  async function andar(dir, rel) {
    let itens;
    try { itens = await fs.promises.readdir(dir, { withFileTypes: true }); } catch (e) {
      if (e.code === 'ENOENT') return;
      throw e;
    }
    for (const it of itens) {
      const r = rel ? `${rel}/${it.name}` : it.name;
      if (!rel && PASTAS_EXCLUIDAS.has(it.name)) continue;
      if (it.isSymbolicLink()) { ignorados.push({ caminho: r, motivo: 'link_simbolico' }); continue; }
      if (it.isDirectory()) { await andar(path.join(dir, it.name), r); continue; }
      if (!it.isFile()) continue;
      if (RE_ARQUIVO_EXCLUIDO.test(it.name) || it.name === '.gitkeep') continue;
      let st;
      try { st = await fs.promises.stat(path.join(dir, it.name)); } catch (e) { if (e.code === 'ENOENT') continue; throw e; }
      arquivos.set(r, { caminho: r, tamanho: st.size, mtimeMs: st.mtimeMs });
    }
  }
  await andar(base, '');
  return { arquivos, ignorados };
}

module.exports = {
  capturarReferencias, documentosDaCaptura, serializarCaptura, lerCapturaSerializada,
  inventariarArquivos, serializarDoc, PASTAS_EXCLUIDAS
};
