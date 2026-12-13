'use strict';

/**
 * Apoio dos testes de backup: ambiente temporário com NeDB real, chaves de
 * teste e simulação do fluxo de assinatura. SÓ dados fictícios.
 * (Fora do padrão *.test.js: não é executado como teste.)
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const Datastore = require('nedb-promises');
const { criarOperacoesCriticas } = require('../../src/services/backup/OperacoesCriticas');
const { criarOrquestrador } = require('../../src/services/backup/BackupOrquestrador');
const { criarDestinoSistemaArquivos } = require('../../src/services/backup/BackupDestino');
const cripto = require('../../src/services/backup/BackupCripto');
const { restaurar } = require('../../src/services/backup/BackupRestauracao');

const SENHA = 'senha-ficticia-de-teste-123';
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const esperar = (ms) => new Promise(r => setTimeout(r, ms));
async function ate(cond, ms = 5000) {
  const fim = Date.now() + ms;
  while (!cond()) { if (Date.now() > fim) throw new Error('condição não atingida'); await esperar(10); }
}

// Par de chaves gerado uma vez (scrypt/PBKDF2 do PEM é lento).
const PAR = cripto.gerarParDeChaves(SENHA);
const CHAVE_PUBLICA = cripto.carregarChavePublica(PAR.chavePublicaPem);
const CHAVE_PRIVADA = cripto.carregarChavePrivada(PAR.chavePrivadaPemCifrada, SENHA);
const ED = crypto.generateKeyPairSync('ed25519');
const ED_PEM = ED.publicKey.export({ type: 'spki', format: 'pem' });
const ED_KEYID = sha(ED.publicKey.export({ type: 'spki', format: 'der' }));

function ambiente(t, extra = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agemob-backup-'));
  const DATA = path.join(tmp, 'data'), STORAGE = path.join(tmp, 'storage'), DESTINO = path.join(tmp, 'destino');
  fs.mkdirSync(DATA); fs.mkdirSync(STORAGE);
  const db = {};
  for (const n of ['autorizacoes', 'imobiliarias', 'logs', 'pagamentos']) {
    db[n] = Datastore.create({ filename: path.join(DATA, `${n}.db`), autoload: true });
  }
  // Espera o carregamento (autoload) e a fila de gravação do NeDB antes de
  // remover a pasta temporária: evita gravações assíncronas após o teste.
  t.after(async () => {
    await Promise.all(Object.values(db).map(d => d.load().catch(() => {})));
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  });
  const amb = {
    tmp, DATA, STORAGE, DESTINO, db,
    chaveIndice: crypto.randomBytes(32),
    operacoes: criarOperacoesCriticas(),
    destino: criarDestinoSistemaArquivos(DESTINO),
    eventos: [],
    arquivoEstado: path.join(STORAGE, 'backups', 'estado.json'),
    escrever(rel, buf) { const a = path.join(STORAGE, ...rel.split('/')); fs.mkdirSync(path.dirname(a), { recursive: true }); fs.writeFileSync(a, buf); },
    orquestrador(op = {}) {
      return criarOrquestrador({
        db, storageBase: STORAGE, operacoes: amb.operacoes, destino: amb.destino,
        chavePublica: CHAVE_PUBLICA, chaveIndice: amb.chaveIndice, arquivoEstado: amb.arquivoEstado,
        confianca: () => ({ chavesDossie: [{ keyId: ED_KEYID, pem: ED_PEM, origem: 'atual' }], tsaRaizesPem: null }),
        notificar: async (e) => { amb.eventos.push(e); },
        drenagemMs: 3000, ...extra, ...op
      });
    },
    async restaurarEm(nome, op = {}) {
      return restaurar({ destino: amb.destino, chavePrivada: CHAVE_PRIVADA, chaveIndice: amb.chaveIndice, alvo: path.join(tmp, nome), ...op });
    }
  };
  return amb;
}

/**
 * Simula o fluxo real de assinatura (server.js /api/autorizacoes/assinar):
 * evidências → registro no banco → PDF → pdfPath → Dossiê → dossiePath,
 * com pausas assíncronas entre as etapas.
 */
async function assinarFicticia(amb, codigo, o = {}) {
  const { assinadoEm = new Date().toISOString(), pausa = 0, comPdf = true, comDossie = true, pdfTruncado = false, chaveDossie = 'confiavel' } = o;
  const dirInc = `tenants/tenantFicticio01/incoming/${codigo}`;
  const assinatura = Buffer.from(`PNG-FICTICIO-${codigo}-` + crypto.randomBytes(48).toString('hex'));
  amb.escrever(`${dirInc}/assinatura/assinatura.png`, assinatura);
  await esperar(pausa);
  const hashDados = sha('dados-' + codigo);
  await amb.db.autorizacoes.insert({
    codigo, status: 'assinado', assinadoEm, hashDadosAutorizacao: hashDados,
    proprietario: { nome: 'Pessoa Ficta de Teste', cpf: '000.000.001-91' },
    evidenciasRecebidas: { caminhoIncoming: dirInc, arquivos: [{ caminhoRelativo: 'assinatura/assinatura.png', sha256: sha(assinatura) }] }
  });
  await esperar(pausa);
  if (!comPdf) return;
  const pdf = Buffer.from(`%PDF-1.4\n% autorizacao ficticia ${codigo}\n${'x'.repeat(300)}` + (pdfTruncado ? '' : '\n%%EOF\n'));
  amb.escrever(`assinados/${codigo}.pdf`, pdf);
  await amb.db.autorizacoes.update({ codigo }, { $set: { pdfPath: `assinados/${codigo}.pdf` } });
  await esperar(pausa);
  if (!comDossie) return;
  const dir = `dossies/2026/11/${codigo}`;
  const comp = {
    'manifesto.json': Buffer.from(JSON.stringify({ codigo, ficticio: true })),
    'timeline.json': Buffer.from(JSON.stringify({ eventos: ['assinatura_realizada'] })),
    'custodia/eventos.json': Buffer.from(JSON.stringify({ eventos: [{ tipo: 'evidencia_ingerida' }] }))
  };
  for (const [rel, b] of Object.entries(comp)) amb.escrever(`${dir}/${rel}`, b);
  amb.escrever(`${dir}/metadata.json`, Buffer.from(JSON.stringify({ statusPreservacao: 'ativo' })));
  const outra = crypto.generateKeyPairSync('ed25519').publicKey;
  const pub = chaveDossie === 'confiavel' ? { keyId: ED_KEYID, chavePublica: ED_PEM }
    : { keyId: sha(outra.export({ type: 'spki', format: 'der' })), chavePublica: outra.export({ type: 'spki', format: 'pem' }) };
  amb.escrever(`${dir}/hashes.json`, Buffer.from(JSON.stringify({
    versaoFormatoHashes: 2, algoritmo: 'SHA-256', hashDadosAutorizacao: hashDados,
    arquivos: [{ caminhoRelativo: 'assinatura/assinatura.png', sha256: sha(assinatura) }],
    componentesDossie: {
      manifesto: { caminho: 'manifesto.json', sha256: sha(comp['manifesto.json']) },
      timeline: { caminho: 'timeline.json', sha256: sha(comp['timeline.json']) },
      custodia: { caminho: 'custodia/eventos.json', sha256: sha(comp['custodia/eventos.json']) },
      pdfOficial: { caminho: `assinados/${codigo}.pdf`, sha256: sha(pdf) }
    },
    hashRaiz: sha('raiz-' + codigo), assinadoPeloServidor: true,
    assinatura: { algoritmo: 'Ed25519', ...pub }
  }, null, 2)));
  await amb.db.autorizacoes.update({ codigo }, { $set: { dossiePath: dir } });
}

function arquivosDoDestino(dir) {
  const saida = [];
  (function andar(d) { for (const it of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, it.name); if (it.isDirectory()) andar(p); else saida.push(p); } })(dir);
  return saida;
}

module.exports = { SENHA, sha, esperar, ate, PAR, CHAVE_PUBLICA, CHAVE_PRIVADA, ED, ED_PEM, ED_KEYID, ambiente, assinarFicticia, arquivosDoDestino };
