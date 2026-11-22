'use strict';

/**
 * Destinos de armazenamento dos backups.
 *
 * Interface (propositalmente SEM exclusão — espelha a credencial do B2 sem
 * permissão de apagar; a retenção é feita pelas regras de ciclo de vida do
 * bucket):
 *   colocar(chave, buffer)  → grava; recusa sobrescrever (imutável)
 *   obter(chave)            → Buffer
 *   existe(chave)           → boolean
 *   listar(prefixo)         → string[] (ordenado)
 *
 * Nesta etapa só existe o destino em sistema de arquivos (simulação local e
 * homologação). O destino S3/B2 entra na próxima etapa (ver BACKUP.md).
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const RE_CHAVE = /^[a-z0-9][a-z0-9_\-./]*$/i;

class ErroDestino extends Error {
  constructor(codigo) { super(codigo); this.codigo = codigo; this.name = 'ErroDestino'; }
}

function validarChave(chave) {
  if (typeof chave !== 'string' || !RE_CHAVE.test(chave) || chave.includes('..') || chave.includes('//') || chave.endsWith('/')) {
    throw new ErroDestino('chave_invalida');
  }
}

function criarDestinoSistemaArquivos(raiz) {
  if (typeof raiz !== 'string' || !raiz) throw new ErroDestino('raiz_ausente');
  const base = path.resolve(raiz);
  const caminho = (chave) => { validarChave(chave); return path.join(base, ...chave.split('/')); };

  return {
    tipo: 'sistema_arquivos',
    async verificarAcesso() {
      try { await fs.promises.mkdir(base, { recursive: true }); await fs.promises.access(base, fs.constants.W_OK); }
      catch { throw new ErroDestino('acesso_negado'); }
    },
    async colocar(chave, buffer) {
      const alvo = caminho(chave);
      await fs.promises.mkdir(path.dirname(alvo), { recursive: true });
      const tmp = `${alvo}.${crypto.randomBytes(6).toString('hex')}.parcial`;
      await fs.promises.writeFile(tmp, buffer, { flag: 'wx' });
      try {
        // link() falha se o destino já existe: imutabilidade sem corrida.
        await fs.promises.link(tmp, alvo);
      } catch (e) {
        if (e.code === 'EEXIST') throw new ErroDestino('objeto_ja_existe');
        throw e;
      } finally {
        await fs.promises.unlink(tmp).catch(() => {});
      }
    },
    async obter(chave) {
      try { return await fs.promises.readFile(caminho(chave)); }
      catch (e) { if (e.code === 'ENOENT') throw new ErroDestino('objeto_inexistente'); throw e; }
    },
    async existe(chave) {
      try { await fs.promises.access(caminho(chave)); return true; } catch { return false; }
    },
    async listar(prefixo) {
      const saida = [];
      async function andar(dir, rel) {
        let itens;
        try { itens = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
        for (const it of itens) {
          const r = rel ? `${rel}/${it.name}` : it.name;
          if (it.isDirectory()) await andar(path.join(dir, it.name), r);
          else if (it.isFile() && !it.name.endsWith('.parcial')) saida.push(r);
        }
      }
      await andar(base, '');
      return saida.filter(k => k.startsWith(prefixo || '')).sort();
    }
  };
}

module.exports = { criarDestinoSistemaArquivos, ErroDestino, validarChave };
