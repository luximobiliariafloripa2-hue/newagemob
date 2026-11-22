'use strict';

/**
 * Destino S3 compatível (Backblaze B2, AWS S3, Cloudflare R2…).
 *
 * Mesma interface do destino em disco — colocar / obter / existe / listar —
 * e, de propósito, NENHUMA operação de exclusão (nem DeleteObject) e nenhuma
 * forma de REDUZIR retenção: a única alteração de retenção é a extensão
 * (garantirRetencao), sem bypass de governance. A credencial em produção
 * também não tem permissão de excluir nem de furar o governance (BACKUP.md).
 *
 *  - Os objetos já chegam cifrados (BackupCripto); o provedor nunca vê conteúdo.
 *  - Integridade no envio: Content-MD5 (validado pelo provedor) e, opcionalmente,
 *    x-amz-checksum-sha256; o orquestrador ainda relê e compara cada objeto.
 *  - Imutabilidade: escrita condicional If-None-Match:* quando o provedor
 *    suporta; senão, HEAD antes do PUT (escritor único) — com Object Lock e
 *    versionamento, mesmo uma sobrescrita não destrói a versão anterior.
 *  - Object Lock por objeto: modo GOVERNANCE/COMPLIANCE e dias por prefixo;
 *    documentos têm a trava estendida pelo orquestrador até a data exigida
 *    pelos manifestos que os citam.
 *  - Novas tentativas do próprio SDK (modo standard) e timeouts de conexão
 *    e de requisição; erros viram códigos estáveis, sem mensagem do provedor
 *    (que pode conter bucket, chave ou identificadores).
 */

const crypto = require('crypto');
const { validarChave, ErroDestino } = require('./BackupDestino');

// Política provisória aprovada (2026-11-22): mensal de 12 meses. Prazos maiores
// só por variável de ambiente e com aval jurídico — uma trava estendida não
// pode ser encurtada, então o padrão nunca pode ser o prazo longo.
const RETENCAO_PADRAO_DIAS = { horario: 3, diario: 35, semanal: 84, mensal: 365, arquivos: 30 };
const MODOS_LOCK = new Set(['GOVERNANCE', 'COMPLIANCE']);

function classificarErro(e) {
  if (e instanceof ErroDestino) return e;
  const status = e && e.$metadata && e.$metadata.httpStatusCode;
  const nome = (e && (e.name || e.Code || e.code)) || '';
  if (status === 412 || nome === 'PreconditionFailed') return new ErroDestino('objeto_ja_existe');
  // Objeto existe, mas nunca recebeu Object Lock (GetObjectRetention).
  if (nome === 'NoSuchObjectLockConfiguration') return new ErroDestino('retencao_inexistente');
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
    // Ler a retenção depois de estendê-la (exige readFileRetentions na chave).
    // Obrigatório em produção: é o que PROVA a proteção de cada documento.
    verificarRetencao = false,
    folgaDias = 2,                     // margem somada ao prazo de cada série
    relogio = () => new Date(),
    cliente = null                     // injeção para testes
  } = config || {};
  if (!endpoint || !regiao || !bucket || !chaveId || !segredo) throw new ErroDestino('configuracao_s3_incompleta');
  if (objectLock !== null && !MODOS_LOCK.has(objectLock)) throw new ErroDestino('object_lock_invalido');
  const dias = { ...RETENCAO_PADRAO_DIAS, ...retencaoDias };

  const {
    S3Client, PutObjectCommand, GetObjectCommand, HeadObjectCommand, ListObjectsV2Command,
    PutObjectRetentionCommand, GetObjectRetentionCommand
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

  // Data em segundos inteiros, arredondada para cima: o provedor pode guardar
  // sem milissegundos, e a releitura não pode parecer menor que o pedido.
  const emSegundos = (d) => new Date(Math.ceil(new Date(d).getTime() / 1000) * 1000);

  function retencaoPara(chave, retencaoAte) {
    if (!objectLock) return {};
    const prefixo = chave.split('/')[0];
    const d = dias[prefixo];
    if (!d) return {};
    const padrao = relogio().getTime() + d * 86400000;
    // Nunca menos que o padrão do prefixo; pode ser mais (documento já nasce
    // protegido pelo prazo da série mais longa desta execução).
    const ate = retencaoAte && new Date(retencaoAte).getTime() > padrao ? new Date(retencaoAte).getTime() : padrao;
    return { ObjectLockMode: objectLock, ObjectLockRetainUntilDate: emSegundos(ate) };
  }

  /**
   * PutObjectRetention exige checksum. O SDK enviaria x-amz-checksum-crc32,
   * que provedores S3 compatíveis podem recusar; trocamos por Content-MD5
   * (aceito pelo B2 também com Object Lock). Roda depois do middleware de
   * checksum e antes da assinatura, então o cabeçalho entra assinado.
   */
  function comContentMd5(cmd) {
    cmd.middlewareStack.addRelativeTo((next) => async (args) => {
      const h = args.request && args.request.headers;
      if (h) {
        for (const k of Object.keys(h)) if (/^x-amz-checksum-|^x-amz-sdk-checksum-algorithm$/i.test(k)) delete h[k];
        h['content-md5'] = crypto.createHash('md5').update(Buffer.from(args.request.body || '')).digest('base64');
      }
      return next(args);
    }, { relation: 'after', toMiddleware: 'flexibleChecksumsMiddleware', name: 'agemobContentMd5' });
    return cmd;
  }

  async function lerRetencao(chave) {
    validarChave(chave);
    try {
      const r = await enviarComando(new GetObjectRetentionCommand({ Bucket: bucket, Key: chave }));
      const ret = (r && r.Retention) || {};
      return { modo: ret.Mode || null, ate: ret.RetainUntilDate ? new Date(ret.RetainUntilDate) : null };
    } catch (e) {
      if (e.codigo === 'retencao_inexistente') return { modo: null, ate: null };
      throw e;
    }
  }

  /**
   * Garante que o objeto fique travado ATÉ PELO MENOS `ateMinimo`.
   *  - nunca reduz: com leitura, só age se a trava atual for menor; sem
   *    leitura, o próprio provedor recusa encurtar (sem bypassGovernance);
   *  - nunca troca o modo de um objeto já travado e nunca envia o cabeçalho
   *    de bypass (a credencial também não tem essa permissão);
   *  - com verificarRetencao, relê e só devolve "confirmado" se a data lida
   *    cobre o pedido.
   */
  async function garantirRetencao(chave, ateMinimo) {
    validarChave(chave);
    if (!objectLock) throw new ErroDestino('object_lock_desligado');
    const alvo = emSegundos(ateMinimo);
    let atual = null;
    if (verificarRetencao) {
      atual = await lerRetencao(chave);
      if (atual.ate && atual.ate.getTime() >= alvo.getTime()) return { ate: atual.ate, alterado: false, confirmado: true };
    }
    const modo = (atual && atual.modo) || objectLock;
    await enviarComando(comContentMd5(new PutObjectRetentionCommand({
      Bucket: bucket, Key: chave, Retention: { Mode: modo, RetainUntilDate: alvo }
    })));
    if (!verificarRetencao) return { ate: alvo, alterado: true, confirmado: false };
    const depois = await lerRetencao(chave);
    if (!depois.ate || depois.ate.getTime() < alvo.getTime()) throw new ErroDestino('retencao_nao_confirmada');
    return { ate: depois.ate, alterado: true, confirmado: true };
  }

  async function existe(chave) {
    validarChave(chave);
    try { await enviarComando(new HeadObjectCommand({ Bucket: bucket, Key: chave })); return true; }
    catch (e) { if (e.codigo === 'objeto_inexistente') return false; throw e; }
  }

  return {
    tipo: 's3',
    // Parâmetros de proteção usados pelo orquestrador (null = sem Object Lock).
    retencao: objectLock ? { modo: objectLock, dias: { ...dias }, folgaDias, verificavel: !!verificarRetencao } : null,
    lerRetencao,
    garantirRetencao,
    async colocar(chave, buffer, { retencaoAte } = {}) {
      validarChave(chave);
      if (!escritaCondicional && await existe(chave)) throw new ErroDestino('objeto_ja_existe');
      await enviarComando(new PutObjectCommand({
        Bucket: bucket, Key: chave, Body: buffer,
        ContentType: 'application/octet-stream',
        ContentLength: buffer.length,
        ContentMD5: crypto.createHash('md5').update(buffer).digest('base64'),
        ...(checksumSha256 ? { ChecksumSHA256: crypto.createHash('sha256').update(buffer).digest('base64') } : {}),
        ...(escritaCondicional ? { IfNoneMatch: '*' } : {}),
        ...retencaoPara(chave, retencaoAte)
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
