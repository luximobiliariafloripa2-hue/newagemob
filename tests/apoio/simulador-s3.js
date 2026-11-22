'use strict';

/**
 * Simulador S3 mínimo (HTTP local) para testar o destino S3 com o SDK real,
 * sem conta nem rede externa. Endereçamento path-style: /<bucket>/<chave>.
 *
 * Cobre: PutObject (Content-MD5 conferido, If-None-Match:*, cabeçalhos de
 * Object Lock registrados), GetObject, HeadObject, ListObjectsV2 paginado,
 * credencial desconhecida (InvalidAccessKeyId), segredo errado
 * (SignatureDoesNotMatch), bucket inexistente e injeção de falhas
 * (erro 5xx, conexão derrubada, atraso, gravar-e-derrubar). Qualquer DELETE
 * é contado e recusado. NÃO verifica a assinatura SigV4 criptograficamente:
 * isso só é provado na homologação contra o B2 real.
 */

const http = require('http');
const crypto = require('crypto');

const xmlErro = (codigo) => `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${codigo}</Code><Message>simulado</Message><RequestId>sim</RequestId></Error>`;

function criarSimuladorS3({ bucket = 'agemob-backup-teste', chaves = { 'chave-teste-id': 'ok', 'chave-segredo-errado': 'assinatura' }, tamanhoPagina = 2 } = {}) {
  const objetos = new Map();
  const registro = { requisicoes: [], exclusoes: 0 };
  const falhas = [];

  const servidor = http.createServer((req, res) => {
    const pedacos = [];
    req.on('data', c => pedacos.push(c));
    req.on('end', async () => {
      const corpo = Buffer.concat(pedacos);
      const url = new URL(req.url, 'http://simulador');
      const [, bucketReq, ...resto] = url.pathname.split('/');
      const chave = resto.map(decodeURIComponent).join('/');
      registro.requisicoes.push({ metodo: req.method, chave, cabecalhos: req.headers });

      const erro = (status, codigo) => {
        res.writeHead(status, { 'content-type': 'application/xml' });
        res.end(req.method === 'HEAD' ? undefined : xmlErro(codigo));
      };

      const cred = /Credential=([^/]+)\//.exec(req.headers.authorization || '');
      const situacaoChave = cred && chaves[cred[1]];
      if (!situacaoChave) return erro(403, 'InvalidAccessKeyId');
      if (situacaoChave === 'assinatura') return erro(403, 'SignatureDoesNotMatch');
      if (bucketReq !== bucket) return erro(404, 'NoSuchBucket');

      const regra = falhas.find(f => f.vezes > 0 && (!f.metodo || f.metodo === req.method) && (!f.prefixo || chave.startsWith(f.prefixo)));
      if (regra) {
        regra.vezes--;
        if (regra.acao === 'erro') return erro(regra.status || 500, regra.status === 503 ? 'ServiceUnavailable' : 'InternalError');
        if (regra.acao === 'derrubar') return req.socket.destroy();
        if (regra.acao === 'atraso') await new Promise(r => setTimeout(r, regra.ms));
      }

      if (req.method === 'DELETE') { registro.exclusoes++; return erro(405, 'MethodNotAllowed'); }

      if (req.method === 'GET' && url.searchParams.get('list-type') === '2') {
        const prefixo = url.searchParams.get('prefix') || '';
        const todas = [...objetos.keys()].filter(k => k.startsWith(prefixo)).sort();
        const inicio = Number(url.searchParams.get('continuation-token') || 0);
        const pagina = todas.slice(inicio, inicio + tamanhoPagina);
        const truncado = inicio + tamanhoPagina < todas.length;
        res.writeHead(200, { 'content-type': 'application/xml' });
        return res.end(`<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>${bucket}</Name><Prefix>${prefixo}</Prefix><KeyCount>${pagina.length}</KeyCount><MaxKeys>${tamanhoPagina}</MaxKeys><IsTruncated>${truncado}</IsTruncated>`
          + (truncado ? `<NextContinuationToken>${inicio + tamanhoPagina}</NextContinuationToken>` : '')
          + pagina.map(k => `<Contents><Key>${k}</Key><Size>${objetos.get(k).corpo.length}</Size></Contents>`).join('')
          + '</ListBucketResult>');
      }

      if (req.method === 'PUT') {
        const md5 = req.headers['content-md5'];
        if (md5 && md5 !== crypto.createHash('md5').update(corpo).digest('base64')) return erro(400, 'BadDigest');
        if (req.headers['if-none-match'] === '*' && objetos.has(chave)) return erro(412, 'PreconditionFailed');
        objetos.set(chave, {
          corpo,
          lock: { modo: req.headers['x-amz-object-lock-mode'] || null, ate: req.headers['x-amz-object-lock-retain-until-date'] || null },
          md5Recebido: !!md5
        });
        if (regra && regra.acao === 'gravarEDerrubar') return req.socket.destroy();
        res.writeHead(200, { etag: `"${crypto.createHash('md5').update(corpo).digest('hex')}"` });
        return res.end();
      }

      const obj = objetos.get(chave);
      if (req.method === 'HEAD') {
        if (!obj) { res.writeHead(404); return res.end(); }
        res.writeHead(200, { 'content-length': obj.corpo.length, 'content-type': 'application/octet-stream' });
        return res.end();
      }
      if (req.method === 'GET') {
        if (!obj) return erro(404, 'NoSuchKey');
        res.writeHead(200, { 'content-length': obj.corpo.length, 'content-type': 'application/octet-stream' });
        return res.end(obj.corpo);
      }
      erro(405, 'MethodNotAllowed');
    });
  });

  return {
    bucket, objetos, registro,
    falhar(regra) { falhas.push({ vezes: 1, ...regra }); },
    limparFalhas() { falhas.length = 0; },
    async iniciar() {
      await new Promise(r => servidor.listen(0, '127.0.0.1', r));
      this.url = `http://127.0.0.1:${servidor.address().port}`;
      return this;
    },
    parar() { return new Promise(r => { servidor.closeAllConnections?.(); servidor.close(() => r()); }); }
  };
}

module.exports = { criarSimuladorS3 };
