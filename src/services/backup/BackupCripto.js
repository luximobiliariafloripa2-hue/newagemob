'use strict';

/**
 * Criptografia autenticada dos objetos de backup (envelope assimétrico).
 *
 *  - Destinatário: par X25519. O servidor conhece só a chave PÚBLICA —
 *    consegue cifrar, nunca decifrar os próprios backups.
 *  - Por objeto: par X25519 efêmero → ECDH → HKDF-SHA256 (sal aleatório)
 *    → chave AES-256-GCM de uso único, IV aleatório de 96 bits.
 *  - AAD = cabeçalho inteiro, que inclui o NOME LÓGICO do objeto: um objeto
 *    trocado de lugar no bucket (ex.: banco antigo no lugar do novo) falha
 *    na autenticação.
 *  - A chave privada fica em PEM PKCS#8 cifrado com senha (nunca em claro).
 *
 * Formato: "AGBK1\n" | uint32BE tamanhoCabecalho | cabecalho JSON | cifrado | tag(16)
 */

const crypto = require('crypto');
const zlib = require('zlib');

// Limite padrão do conteúdo descomprimido: um objeto forjado por quem tem a
// chave pública não pode virar uma bomba de descompressão.
const MAX_DESCOMPRIMIDO_PADRAO = 1024 * 1024 * 1024;

const MAGIA = Buffer.from('AGBK1\n', 'ascii');
const INFO_HKDF = 'agemob-backup-v1';

class ErroCriptoBackup extends Error {
  constructor(codigo) { super(codigo); this.codigo = codigo; this.name = 'ErroCriptoBackup'; }
}

function idDaChavePublica(chavePublica) {
  return crypto.createHash('sha256').update(chavePublica.export({ type: 'spki', format: 'der' })).digest('hex');
}

function carregarChavePublica(pem) {
  let chave;
  try { chave = crypto.createPublicKey(pem); } catch { throw new ErroCriptoBackup('chave_publica_ilegivel'); }
  if (chave.asymmetricKeyType !== 'x25519') throw new ErroCriptoBackup('chave_publica_algoritmo_invalido');
  return chave;
}

/** Senha obrigatória: a chave privada nunca é aceita em claro. */
function carregarChavePrivada(pemCifrado, senha) {
  if (!/-----BEGIN ENCRYPTED PRIVATE KEY-----/.test(String(pemCifrado))) {
    throw new ErroCriptoBackup('chave_privada_nao_cifrada');
  }
  let chave;
  try { chave = crypto.createPrivateKey({ key: pemCifrado, format: 'pem', passphrase: senha }); }
  catch { throw new ErroCriptoBackup('senha_ou_chave_privada_invalida'); }
  if (chave.asymmetricKeyType !== 'x25519') throw new ErroCriptoBackup('chave_privada_algoritmo_invalido');
  return chave;
}

function gerarParDeChaves(senha) {
  if (typeof senha !== 'string' || senha.length < 12) throw new ErroCriptoBackup('senha_curta');
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519', {
    publicKeyEncoding:  { type: 'spki',  format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: senha }
  });
  return { chavePublicaPem: publicKey, chavePrivadaPemCifrada: privateKey, keyId: idDaChavePublica(crypto.createPublicKey(publicKey)) };
}

function derivarChave(compartilhado, sal, epkDer, destinatarioDer) {
  const info = Buffer.concat([Buffer.from(INFO_HKDF), epkDer, destinatarioDer]);
  return Buffer.from(crypto.hkdfSync('sha256', compartilhado, sal, info, 32));
}

/**
 * comprimir: gzip síncrono antes de cifrar (objetos pequenos).
 * jaComprimido: o chamador já entregou gzip (feito de forma assíncrona, fora
 * do event loop, para bancos grandes) — só marca o cabeçalho.
 */
function cifrar(dados, chavePublica, nomeLogico, { comprimir = false, jaComprimido = false } = {}) {
  if (comprimir && !jaComprimido) dados = zlib.gzipSync(dados, { level: 6 });
  const marcarGzip = comprimir || jaComprimido;
  const destinatarioDer = chavePublica.export({ type: 'spki', format: 'der' });
  const efemera = crypto.generateKeyPairSync('x25519');
  const epkDer = efemera.publicKey.export({ type: 'spki', format: 'der' });
  const compartilhado = crypto.diffieHellman({ privateKey: efemera.privateKey, publicKey: chavePublica });
  const sal = crypto.randomBytes(32);
  const iv = crypto.randomBytes(12);
  const chave = derivarChave(compartilhado, sal, epkDer, destinatarioDer);
  const cabecalho = Buffer.from(JSON.stringify({
    v: 1, alg: 'X25519-HKDF-SHA256-AES-256-GCM',
    kid: idDaChavePublica(chavePublica),
    epk: epkDer.toString('base64'), sal: sal.toString('base64'), iv: iv.toString('base64'),
    nome: nomeLogico,
    ...(marcarGzip ? { cmp: 'gzip' } : {})
  }), 'utf8');
  const tam = Buffer.alloc(4); tam.writeUInt32BE(cabecalho.length);
  const aad = Buffer.concat([MAGIA, tam, cabecalho]);
  const c = crypto.createCipheriv('aes-256-gcm', chave, iv);
  c.setAAD(aad);
  const cifrado = Buffer.concat([c.update(dados), c.final()]);
  chave.fill(0);
  return Buffer.concat([aad, cifrado, c.getAuthTag()]);
}

function lerCabecalho(objeto) {
  if (!Buffer.isBuffer(objeto) || objeto.length < MAGIA.length + 4 + 16 || !objeto.subarray(0, MAGIA.length).equals(MAGIA)) {
    throw new ErroCriptoBackup('formato_invalido');
  }
  const tam = objeto.readUInt32BE(MAGIA.length);
  const fimCab = MAGIA.length + 4 + tam;
  if (tam > 64 * 1024 || fimCab + 16 > objeto.length) throw new ErroCriptoBackup('formato_invalido');
  let cab;
  try { cab = JSON.parse(objeto.subarray(MAGIA.length + 4, fimCab).toString('utf8')); }
  catch { throw new ErroCriptoBackup('formato_invalido'); }
  if (!cab || cab.v !== 1 || cab.alg !== 'X25519-HKDF-SHA256-AES-256-GCM') throw new ErroCriptoBackup('versao_nao_suportada');
  return { cab, fimCab };
}

function decifrar(objeto, chavePrivada, nomeEsperado, { maxDescomprimido = MAX_DESCOMPRIMIDO_PADRAO } = {}) {
  const { cab, fimCab } = lerCabecalho(objeto);
  const chavePublica = crypto.createPublicKey(chavePrivada);
  if (cab.kid !== idDaChavePublica(chavePublica)) throw new ErroCriptoBackup('chave_incorreta');
  if (nomeEsperado !== undefined && cab.nome !== nomeEsperado) throw new ErroCriptoBackup('nome_logico_divergente');
  let chave, claro;
  try {
    const epkDer = Buffer.from(cab.epk, 'base64');
    const epk = crypto.createPublicKey({ key: epkDer, format: 'der', type: 'spki' });
    const compartilhado = crypto.diffieHellman({ privateKey: chavePrivada, publicKey: epk });
    chave = derivarChave(compartilhado, Buffer.from(cab.sal, 'base64'), epkDer, chavePublica.export({ type: 'spki', format: 'der' }));
    const d = crypto.createDecipheriv('aes-256-gcm', chave, Buffer.from(cab.iv, 'base64'));
    d.setAAD(objeto.subarray(0, fimCab));
    d.setAuthTag(objeto.subarray(objeto.length - 16));
    claro = Buffer.concat([d.update(objeto.subarray(fimCab, objeto.length - 16)), d.final()]);
  } catch {
    throw new ErroCriptoBackup('autenticacao_falhou');
  } finally {
    if (chave) chave.fill(0);
  }
  if (cab.cmp === undefined) return claro;
  if (cab.cmp !== 'gzip') throw new ErroCriptoBackup('compressao_nao_suportada');
  try { return zlib.gunzipSync(claro, { maxOutputLength: maxDescomprimido }); }
  catch { throw new ErroCriptoBackup('descompressao_falhou'); }
}

/** Nome do objeto de arquivo: HMAC do sha256 do conteúdo (não revela o hash puro). */
function nomeObjetoArquivo(chaveIndice, sha256) {
  return 'arquivos/' + crypto.createHmac('sha256', chaveIndice).update(sha256).digest('hex') + '.agbk';
}

const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');

/** HMAC do manifesto (sem o próprio campo), ligado ao nome lógico do objeto. */
function autenticarManifesto(chaveIndice, nomeLogico, manifesto) {
  const { autenticacao, ...resto } = manifesto;
  return crypto.createHmac('sha256', chaveIndice).update(nomeLogico + '\n' + JSON.stringify(resto)).digest('hex');
}

function manifestoAutentico(chaveIndice, nomeLogico, manifesto) {
  if (typeof manifesto.autenticacao !== 'string' || !/^[a-f0-9]{64}$/.test(manifesto.autenticacao)) return false;
  return crypto.timingSafeEqual(Buffer.from(manifesto.autenticacao, 'hex'), Buffer.from(autenticarManifesto(chaveIndice, nomeLogico, manifesto), 'hex'));
}

module.exports = {
  ErroCriptoBackup, carregarChavePublica, carregarChavePrivada, gerarParDeChaves,
  cifrar, decifrar, lerCabecalho, nomeObjetoArquivo, idDaChavePublica, sha256,
  autenticarManifesto, manifestoAutentico
};
