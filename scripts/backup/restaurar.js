#!/usr/bin/env node
'use strict';

/**
 * Restaura um backup para uma pasta NOVA (nunca sobre dados existentes).
 *
 * Uso:
 *   node scripts/backup/restaurar.js (--origem <pasta-do-destino> | --origem-s3 <config-s3.json>) \
 *        --chave-privada <arquivo.pem cifrado> --chave-indice <backup-chave-indice.txt> \
 *        --alvo <pasta-nova> \
 *        [--manifesto <chave>|ultimo] [--serie horario|diario|semanal|mensal] [--listar]
 *
 * A senha da chave privada é digitada sem eco (ou lida da 1ª linha do stdin
 * quando redirecionado). A chave privada nunca é aceita por argumento nem por
 * variável de ambiente, e nada sensível é impresso.
 *
 * config-s3.json (fora do repositório, permissão restrita; use uma chave SÓ DE
 * LEITURA, distinta da chave de escrita do servidor):
 *   { "endpoint": "https://s3.<regiao>.backblazeb2.com", "regiao": "<regiao>",
 *     "bucket": "<bucket>", "chaveId": "<id>", "segredo": "<segredo>" }
 *
 * Saída: <alvo>/data, <alvo>/storage, <alvo>/confianca/relatorio-restauracao.json.
 * Código de saída 0 só quando a verificação pós-restauração passou.
 */

const fs = require('fs');
const { carregarChavePrivada } = require('../../src/services/backup/BackupCripto');
const { criarDestinoSistemaArquivos } = require('../../src/services/backup/BackupDestino');
const { criarDestinoS3 } = require('../../src/services/backup/BackupDestinoS3');
const { restaurar, listarManifestos } = require('../../src/services/backup/BackupRestauracao');
const { lerSenha } = require('./senha');

function arg(nome) { const i = process.argv.indexOf(nome); return i > 0 ? process.argv[i + 1] : null; }

async function main() {
  const origem = arg('--origem');
  const origemS3 = arg('--origem-s3');
  if (!origem === !origemS3) { console.error('Uso: ver cabeçalho de scripts/backup/restaurar.js'); process.exit(2); }
  let destino;
  if (origemS3) {
    let c;
    try { c = JSON.parse(fs.readFileSync(origemS3, 'utf8')); } catch { console.error('ERRO: config-s3 ilegivel'); process.exit(2); }
    destino = criarDestinoS3({ endpoint: c.endpoint, regiao: c.regiao, bucket: c.bucket, chaveId: c.chaveId, segredo: c.segredo });
  } else {
    destino = criarDestinoSistemaArquivos(origem);
  }

  if (process.argv.includes('--listar')) {
    for (const k of await listarManifestos(destino, arg('--serie'))) console.log(k);
    return;
  }
  const arquivoChave = arg('--chave-privada');
  const arquivoIndice = arg('--chave-indice');
  const alvo = arg('--alvo');
  if (!arquivoChave || !arquivoIndice || !alvo) { console.error('Uso: ver cabeçalho de scripts/backup/restaurar.js'); process.exit(2); }

  const senha = await lerSenha('Senha da chave privada do backup: ');
  const chavePrivada = carregarChavePrivada(fs.readFileSync(arquivoChave, 'utf8'), senha);

  const chaveIndice = Buffer.from(fs.readFileSync(arquivoIndice, 'utf8').trim(), 'hex');
  const relatorio = await restaurar({
    destino, chavePrivada, chaveIndice, alvo,
    manifesto: arg('--manifesto') || 'ultimo', serie: arg('--serie') || undefined,
    aoProgresso: (p) => console.error(`  … ${p.etapa}${p.restaurados ? ` ${p.restaurados}/${p.total}` : ''}`)
  });
  console.log(JSON.stringify({
    manifesto: relatorio.manifesto, situacaoNoBackup: relatorio.situacaoNoBackup, capturadoEm: relatorio.capturadoEm,
    colecoes: relatorio.colecoes, arquivos: relatorio.arquivos,
    verificacaoOk: relatorio.verificacao.ok, divergencias: relatorio.verificacao.divergencias.length,
    chavesDossieNaoConfiaveis: relatorio.chavesDossieNaoConfiaveis.length
  }, null, 2));
  process.exit(relatorio.verificacao.ok ? 0 : 3);
}

main().catch((e) => { console.error(`ERRO: ${e.codigo || 'falha'}${e.detalhe ? ` (${e.detalhe})` : ''}`); process.exit(1); });
