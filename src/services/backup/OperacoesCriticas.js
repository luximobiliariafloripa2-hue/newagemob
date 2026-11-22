'use strict';

/**
 * Trava de operações críticas — garante que o backup só fotografe o banco
 * quando nenhuma operação de várias etapas (assinatura, pagamento, cadastro,
 * logo…) estiver no meio do caminho.
 *
 * Modelo leitores/escritor com preferência ao escritor:
 *  - cada operação crítica adquire uma "concessão" (várias ao mesmo tempo);
 *  - a captura do backup fecha a porta: novas operações ESPERAM (não são
 *    recusadas) e a captura aguarda as concessões ativas terminarem, até um
 *    limite; estourado o limite, a porta reabre e o backup é adiado;
 *  - a reentrância é tratada por AsyncLocalStorage: uma operação que já
 *    detém concessão ativa não fica presa na própria porta (evita deadlock).
 *
 * No HTTP, a concessão é liberada quando o handler chama res.end() (fim da
 * resposta) — não no evento 'close', que dispara quando o cliente desconecta
 * enquanto o handler ainda está gravando.
 */

const { AsyncLocalStorage } = require('async_hooks');

const METODOS_SEGUROS = new Set(['GET', 'HEAD', 'OPTIONS']);
const CONCESSAO_DA_REQUISICAO = Symbol('concessaoBackup');
// Conexão fechada SEM res.end(): pode ser cliente que desistiu (o handler
// segue gravando) ou exceção depois de a resposta começar (o Express destrói
// o socket). Espera-se uma carência maior que o pior caso de uma operação
// (TSA até 120 s) antes de liberar; o middleware de erros libera na hora
// quando a exceção chega ao Express.
const CARENCIA_APOS_FECHAR_MS = 150 * 1000;

class ErroPortaEncerrada extends Error {
  constructor() { super('servidor_encerrando'); this.codigo = 'servidor_encerrando'; }
}

function criarOperacoesCriticas({ concessaoMaximaMs = 10 * 60 * 1000, carenciaAposFecharMs = CARENCIA_APOS_FECHAR_MS, aoExpirar = () => {} } = {}) {
  const contexto = new AsyncLocalStorage();
  const ativas = new Set();
  let porta = null;          // { promessa, abrir } enquanto fechada
  let encerrado = false;
  const esperandoVazio = new Set();

  function notificarSeVazio() {
    if (ativas.size === 0) for (const r of esperandoVazio) r();
  }

  function criarConcessao(rotulo) {
    const concessao = { rotulo, ativa: true, inicio: Date.now(), temporizador: null };
    concessao.temporizador = setTimeout(() => {
      if (!concessao.ativa) return;
      // Concessão "vazada" (handler que nunca respondeu): libera para não
      // bloquear backups para sempre, mas registra — o backup seguinte
      // ainda passa pela checagem de invariantes.
      aoExpirar(rotulo);
      liberar(concessao);
    }, concessaoMaximaMs);
    if (concessao.temporizador.unref) concessao.temporizador.unref();
    ativas.add(concessao);
    return concessao;
  }

  function liberar(concessao) {
    if (!concessao.ativa) return;
    concessao.ativa = false;
    clearTimeout(concessao.temporizador);
    ativas.delete(concessao);
    notificarSeVazio();
  }

  async function adquirir(rotulo) {
    const atual = contexto.getStore();
    if (atual && atual.ativa) return { concessao: null, liberar: () => {} }; // reentrante
    while (porta || encerrado) {
      if (encerrado) throw new ErroPortaEncerrada();
      await porta.promessa;
    }
    const concessao = criarConcessao(rotulo);
    return { concessao, liberar: () => liberar(concessao) };
  }

  async function executar(rotulo, fn) {
    const { concessao, liberar: soltar } = await adquirir(rotulo);
    if (!concessao) return fn();
    try {
      return await contexto.run(concessao, fn);
    } finally {
      soltar();
    }
  }

  function middleware() {
    return function travaOperacoesCriticas(req, res, next) {
      if (METODOS_SEGUROS.has(req.method)) return next();
      adquirir(`http:${req.method}`).then(({ concessao, liberar: soltar }) => {
        if (!concessao) return next();
        req[CONCESSAO_DA_REQUISICAO] = soltar;
        const endOriginal = res.end;
        res.end = function (...args) {
          res.end = endOriginal;
          try { return endOriginal.apply(this, args); } finally { soltar(); }
        };
        res.once('close', () => {
          if (!concessao.ativa || res.writableEnded) return;
          const t = setTimeout(() => { if (concessao.ativa) { aoExpirar(`${concessao.rotulo}:fechada_sem_resposta`); soltar(); } }, carenciaAposFecharMs);
          if (t.unref) t.unref();
        });
        contexto.run(concessao, () => next());
      }, (e) => {
        if (e instanceof ErroPortaEncerrada) {
          res.status(503).set('Retry-After', '30').json({ erro: 'Servidor reiniciando. Tente novamente em instantes.' });
          return;
        }
        next(e);
      });
    };
  }

  /**
   * Middleware de ERRO (4 parâmetros), registrado por último: quando a
   * exceção de um handler chega ao Express, o handler terminou — libera a
   * concessão na hora (inclusive se a resposta já tinha começado, caso em
   * que o Express destrói o socket sem chamar res.end()). Não altera o
   * tratamento do erro: apenas repassa.
   */
  function middlewareErros() {
    return function liberarConcessaoEmErro(err, req, _res, next) {
      const soltar = req && req[CONCESSAO_DA_REQUISICAO];
      if (soltar) soltar();
      next(err);
    };
  }

  function esperarVazio(timeoutMs) {
    if (ativas.size === 0) return Promise.resolve(true);
    return new Promise((resolve) => {
      let resolver;
      const t = setTimeout(() => { esperandoVazio.delete(resolver); resolve(false); }, timeoutMs);
      resolver = () => { clearTimeout(t); esperandoVazio.delete(resolver); resolve(true); };
      esperandoVazio.add(resolver);
    });
  }

  /**
   * Fecha a porta e espera as operações ativas terminarem.
   * Retorna { ok, reabrir, ativas }. Quem chama DEVE chamar reabrir().
   */
  async function fecharParaCaptura(timeoutMs) {
    if (porta) throw new Error('captura_ja_em_andamento');
    let abrir;
    const promessa = new Promise(r => { abrir = r; });
    porta = { promessa, abrir };
    const reabrir = () => {
      if (porta && porta.promessa === promessa) { porta = null; abrir(); }
    };
    const ok = await esperarVazio(timeoutMs);
    return { ok, reabrir, ativas: ativas.size };
  }

  /** Desligamento: recusa novas operações e espera as ativas (até timeout). */
  async function encerrar(timeoutMs) {
    encerrado = true;
    if (porta) porta.abrir(); // quem esperava a porta recebe 503
    return esperarVazio(timeoutMs);
  }

  return {
    adquirir, executar, middleware, middlewareErros, fecharParaCaptura, encerrar,
    estado: () => ({ ativas: ativas.size, portaFechada: !!porta, encerrado })
  };
}

module.exports = { criarOperacoesCriticas, ErroPortaEncerrada };
