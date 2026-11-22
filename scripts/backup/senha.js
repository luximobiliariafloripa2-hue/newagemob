'use strict';

/**
 * Leitura de senha sem expô-la: nunca por argumento de linha de comando nem
 * por variável de ambiente (ficariam no histórico do shell, na lista de
 * processos ou no painel do Render).
 *  - terminal interativo: digitação sem eco;
 *  - entrada redirecionada (pipe): primeira linha do stdin — usado pelos
 *    testes automatizados e por cofres de senha que injetam via pipe.
 */

function lerLinhaStdin() {
  return new Promise((resolve, reject) => {
    let dados = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => {
      dados += c;
      const i = dados.indexOf('\n');
      if (i >= 0) { process.stdin.pause(); resolve(dados.slice(0, i).replace(/\r$/, '')); }
    });
    process.stdin.on('end', () => resolve(dados.replace(/\r?\n$/, '')));
    process.stdin.on('error', reject);
  });
}

function lerSenhaSemEco(rotulo) {
  return new Promise((resolve, reject) => {
    process.stderr.write(rotulo);
    const stdin = process.stdin;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let senha = '';
    const aoDigitar = (ch) => {
      for (const c of ch) {
        if (c === '\r' || c === '\n') { fim(); resolve(senha); return; }
        if (c === '\u0003') { fim(); reject(new Error('cancelado')); return; }
        if (c === '\u007f' || c === '\b') senha = senha.slice(0, -1);
        else senha += c;
      }
    };
    const fim = () => { stdin.setRawMode(false); stdin.pause(); stdin.removeListener('data', aoDigitar); process.stderr.write('\n'); };
    stdin.on('data', aoDigitar);
  });
}

async function lerSenha(rotulo) {
  return process.stdin.isTTY ? lerSenhaSemEco(rotulo) : lerLinhaStdin();
}

module.exports = { lerSenha };
