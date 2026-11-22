#!/usr/bin/env node
'use strict';

/**
 * Gera, NA MÁQUINA DO RESPONSÁVEL (nunca no Render), o material de chaves
 * do backup:
 *   backup-chave-privada.pem   PKCS#8 cifrado com senha → cofre offline (2 cópias)
 *   backup-chave-publica.pem   → variável BACKUP_CHAVE_PUBLICA do servidor
 *   backup-chave-indice.txt    → variável BACKUP_CHAVE_INDICE do servidor
 *
 * Uso: node scripts/backup/gerar-chaves.js --saida <pasta-nova-ou-vazia>
 * A senha é digitada sem eco (duas vezes). Nada sensível é impresso.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { gerarParDeChaves } = require('../../src/services/backup/BackupCripto');
const { lerSenha } = require('./senha');

async function main() {
  const i = process.argv.indexOf('--saida');
  const saida = i > 0 ? process.argv[i + 1] : null;
  if (!saida) { console.error('Uso: node scripts/backup/gerar-chaves.js --saida <pasta>'); process.exit(2); }
  if (fs.existsSync(saida) && fs.readdirSync(saida).length) { console.error('ERRO: a pasta de saída precisa estar vazia.'); process.exit(2); }

  const senha = await lerSenha('Senha da chave privada (mín. 12 caracteres): ');
  if (process.stdin.isTTY) {
    const conf = await lerSenha('Repita a senha: ');
    if (conf !== senha) { console.error('ERRO: as senhas não conferem.'); process.exit(2); }
  }
  const par = gerarParDeChaves(senha);
  fs.mkdirSync(saida, { recursive: true });
  const opcoes = { flag: 'wx', mode: 0o600 };
  fs.writeFileSync(path.join(saida, 'backup-chave-privada.pem'), par.chavePrivadaPemCifrada, opcoes);
  fs.writeFileSync(path.join(saida, 'backup-chave-publica.pem'), par.chavePublicaPem, opcoes);
  fs.writeFileSync(path.join(saida, 'backup-chave-indice.txt'), crypto.randomBytes(32).toString('hex') + '\n', opcoes);
  console.log(`Chaves geradas em ${path.resolve(saida)} (keyId ${par.keyId.slice(0, 16)}…).`);
  console.log('Guarde a chave privada e a senha em cofres separados. Sem elas, nenhum backup pode ser aberto.');
}

main().catch((e) => { console.error(`ERRO: ${e.codigo || e.message}`); process.exit(1); });
