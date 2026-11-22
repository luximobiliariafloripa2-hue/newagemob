'use strict';

/**
 * Destino S3 compatível (Backblaze B2, AWS S3, Cloudflare R2…).
 *
 * Mesma interface do destino em disco — colocar / obter / existe / listar —
 * e, de propósito, NENHUMA operação de exclusão (nem DeleteObject, nem
 * alteração de retenção). A credencial em produção também não deve ter
 * essas permissões (ver BACKUP.md).
 *
 *  - Os objetos já chegam cifrados (BackupCripto); o provedor nunca vê conteúdo.
 *  - Integridade no envio: Content-MD5 (validado pelo provedor) e, opcionalmente,
 *    x-amz-checksum-sha256; o orquestrador ainda relê e compara cada objeto.
 *  - Imutabilidade: escrita condicional If-None-Match:* quando o provedor
 *    suporta; senão, HEAD antes do PUT (escritor único) — com Object Lock e
 *    versionamento, mesmo uma sobrescrita não destrói a versão anterior.
 *  - Object Lock por objeto: modo GOVERNANCE/COMPLIANCE e dias por prefixo.
 *  - Novas tentativas do próprio SDK (modo standard) e timeouts de conexão
 *    e de requisição; erros viram códigos estáveis, sem mensagem do provedor
 *    (que pode conter bucket, chave ou identificadores).
 */

const crypto = require('crypto');
const { validarChave, ErroDestino } = require('./BackupDestino');

const RETENCAO_PADRAO_DIAS = { horario: 3, diario: 35, semanal: 84, mensal: 1826, arquivos: 30 };
const MODOS_LOCK = new Set(['GOVERNANCE', 'COMPLIANCE']);

function classificarErro(e) {
  if (e instanceof ErroDestino) return e;
  const status = e && e.$metadata && e.$metadata.httpStatusCode;
  const nome = (e && (e.name || e.Code || e.code)) || '';
  if (status === 412 || nome === 'PreconditionFailed') return new ErroDestino('objeto_ja_existe');
  // NoSuchBucket também vem com 404: precisa ser testado antes do 404 genérico.
  if (nome === 'NoSuchBucket') return new ErroDestino('bucket_inexistente');
  if (status === 404 || nome === 'NoSuchKey' || nome === 'NotFound') return new ErroDestino('objeto_inexistente');
  if (['InvalidAccessKeyId', 'SignatureDoesNotMatch', 'InvalidToken', 'ExpiredToken', 'Unauthorized'].includes(nome) || status === 401) {
    return new ErroDestino('credenciais_invalidas');
  }
  if (nome === 'AccessDenied' || status === 403) return new ErroDestino('acesso_negado');
  if (['TimeoutError', 'RequestTimeout', 'AbortError', 'ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN'].includes(nome)
      || (e && ['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN'].includes(e.code))) {
    return new ErroDestino('conexao_falhou');
  }
  if (status >= 500) return new ErroDestino('provedor_indisponivel');
  return new ErroDestino('erro_destino');
}

function criarDestinoS3(config) {
  const {
    endpoint, regiao, bucket, chaveId, segredo,
    objectLock = null,                 // 'GOVERNANCE' | 'COMPLIANCE' | null
    retencaoDias = {},
    escritaCondicional = false,
    checksumSha256 = false,
    tentativas = 4,
    timeoutConexaoMs = 5000,
    timeoutRequisicaoMs = 120000,
    caminhoNoEstilo = true,            // path-style (B2 aceita os dois)
    relogio = () => new Date(),
    cliente = null                     // injeção para testes
  } = config || {};
  if (!endpoint || !regiao || !bucket || !chaveId || !segredo) throw new ErroDestino('configuracao_s3_incompleta');
  if (objectLock !== null && !MODOS_LOCK.has(objectLock)) throw new ErroDestino('object_lock_invalido');
  const dias = { ...RETENCAO_PADRAO_DIAS, ...retencaoDias };

  const {
    S3Client, PutObjectCommand, GetObjectCommand, HeadObjectCommand, ListObjectsV2Command
  } = require('@aws-sdk/client-s3');

  const s3 = cliente || new S3Client({
    endpoint, region: regiao, forcePathStyle: caminhoNoEstilo,
    credentials: { accessKeyId: chaveId, secretAccessKey: segredo },
    maxAttempts: tentativas, retryMode: 'standard',
    // Provedores S3 compatíveis nem sempre aceitam os checksums CRC32 que o
    // SDK passou a enviar por padrão; a integridade é garantida por
    // Content-MD5, SHA-256 opcional e releitura pelo orquestrador.
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
    requestHandler: { connectionTimeout: timeoutConexaoMs, requestTimeout: timeoutRequisicaoMs }
  });

  // Prazo total por comando (inclui as novas tentativas do SDK): sem ele, um
  // provedor que aceita a conexão e não responde travaria o backup. O
  // requestTimeout do handler HTTP sozinho não se mostrou confiável nos testes.
  async function enviarComando(cmd) {
    try { return await s3.send(cmd, { abortSignal: AbortSignal.timeout(timeoutRequisicaoMs) }); }
    catch (e) { throw classificarErro(e); }
  }

  function retencaoPara(chave) {
    if (!objectLock) return {};
    const prefixo = chave.split('/')[0];
    const d = dias[prefixo];
    if (!d) return {};
    return { ObjectLockMode: objectLock, ObjectLockRetainUntilDate: new Date(relogio().getTime() + d * 86400000) };
  }

  async function existe(chave) {
    validarChave(chave);
    try { await enviarComando(new HeadObjectCommand({ Bucket: bucket, Key: chave })); return true; }
    catch (e) { if (e.codigo === 'objeto_inexistente') return false; throw e; }
  }

  return {
    tipo: 's3',
    async colocar(chave, buffer) {
      validarChave(chave);
      if (!escritaCondicional && await existe(chave)) throw new ErroDestino('objeto_ja_existe');
      await enviarComando(new PutObjectCommand({
        Bucket: bucket, Key: chave, Body: buffer,
        ContentType: 'application/octet-stream',
        ContentLength: buffer.length,
        ContentMD5: crypto.createHash('md5').update(buffer).digest('base64'),
        ...(checksumSha256 ? { ChecksumSHA256: crypto.createHash('sha256').update(buffer).digest('base64') } : {}),
        ...(escritaCondicional ? { IfNoneMatch: '*' } : {}),
        ...retencaoPara(chave)
      }));
    },
    async obter(chave) {
      validarChave(chave);
      const r = await enviarComando(new GetObjectCommand({ Bucket: bucket, Key: chave }));
      try { return Buffer.from(await r.Body.transformToByteArray()); }
      catch (e) { throw classificarErro(e); }
    },
    existe,
    /**
     * Checagem barata (lista 1 objeto) antes de cada backup: falha cedo, com
     * código preciso (credencial, bucket, rede), sem fechar a porta das
     * operações críticas à toa. Exige só a permissão de listar.
     */
    async verificarAcesso() {
      await enviarComando(new ListObjectsV2Command({ Bucket: bucket, Prefix: 'horario/', MaxKeys: 1 }));
    },
    async listar(prefixo) {
      const saida = [];
      let token;
      do {
        const r = await enviarComando(new ListObjectsV2Command({ Bucket: bucket, Prefix: prefixo || undefined, ContinuationToken: token }));
        for (const o of r.Contents || []) saida.push(o.Key);
        token = r.IsTruncated ? r.NextContinuationToken : undefined;
      } while (token);
      return saida.sort();
    }
  };
}

module.exports = { criarDestinoS3, classificarErro, RETENCAO_PADRAO_DIAS };
