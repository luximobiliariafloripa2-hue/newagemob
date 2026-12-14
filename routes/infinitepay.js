'use strict';

// AGEMOB — checkout e confirmação de pagamento pela InfinitePay (M9-02;
// mensal e anual no Bloco 3).
//
//   GET  /api/pagamentos/planos        planos vendáveis com condições mensal/anual
//   POST /api/pagamentos/criar         { planoId, periodicidade } → link de pagamento
//   GET  /api/pagamentos               histórico de pedidos do tenant
//   GET  /api/pagamentos/:orderNsu     status do pedido; com transaction_nsu
//                                      e slug também confirma (caminho B)
//   GET  /api/pagamentos/admin/lista   (Super Admin) pedidos, filtro por tenant
//   POST /api/pagamentos/admin/:orderNsu/estorno  (Super Admin) registra estorno
//   POST /api/webhooks/infinitepay     gatilho de confirmação (caminho A)
//
// O webhook não é assinado: dele só se aproveitam order_nsu, transaction_nsu
// e invoice_slug, e nada é gravado sem payment_check positivo. Tenant, plano,
// periodicidade e valor vêm sempre do registro local, calculado no servidor.
//
// Anual: UMA cobrança do valor total; o comprador escolhe as parcelas (até
// 12x) no checkout. As taxas do parcelamento ficam com o comprador, salvo
// INFINITEPAY_PARCELAS_SEM_JUROS (options.assured_installments).
//
// Estorno e cancelamento só são feitos no app/conta web da InfinitePay (não
// há API); o Super Admin registra o estorno aqui, o que retira o período
// concedido por aquele pagamento.
//
// Aplicação do plano: aplicacaoStatus pending → processing (claim atômico)
// → applied | failed. failed/processing parados exigem reconciliação manual;
// nada é reaplicado automaticamente.
//
// Com INFINITEPAY_DESATIVADO=true (homologação, M11): /criar e o webhook
// respondem 503 sem gravar nada; a consulta de pedido só lê o registro local.

const express = require('express');
const crypto = require('crypto');
const { ErroInfinitepay } = require('../services/infinitepayService');
const { condicoesPlano, PERIODICIDADES } = require('../src/services/planos/TabelaPrecos');

const RE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const RE_ID_EXTERNO = /^[A-Za-z0-9_-]{1,100}$/;
const VALIDADE_LINK_MS = 48 * 60 * 60 * 1000;
// Pedido em aberto reaproveitado se o link ainda vale por pelo menos 1 h:
// a mesma compra nunca tem dois links pagáveis.
const FOLGA_REUSO_MS = 60 * 60 * 1000;
const MSG_DESATIVADO = 'Pagamento temporariamente indisponível: ambiente de homologação, sem cobrança.';

function expirado(pag, agora = Date.now()) {
  return pag.status === 'pending' && !!pag.validoAte && Date.parse(pag.validoAte) <= agora;
}

// Status mostrado ao tenant: aprovado só com o plano efetivamente aplicado.
function statusPublico(pag) {
  if (pag.status === 'approved') return pag.aplicacaoStatus === 'applied' ? 'approved' : 'processing';
  if (expirado(pag)) return 'expired';
  return pag.status;
}

// Visão do pedido para o tenant e o Super Admin: só dados do próprio pedido.
function resumoPedido(pag) {
  return {
    orderNsu: pag.orderNsu,
    planoNome: pag.planoNome,
    periodicidade: pag.periodicidade || 'mensal',
    valorCentavos: pag.valorCentavos,
    valorOriginalCentavos: pag.valorOriginalCentavos ?? pag.valorCentavos,
    descontoCentavos: pag.descontoCentavos ?? 0,
    valorPagoCentavos: pag.valorPagoCentavos ?? null,
    metodo: pag.metodo || null,
    parcelas: pag.parcelas || null,
    status: statusPublico(pag),
    criadoEm: pag.criadoEm,
    aprovadoEm: pag.aprovadoEm || null,
    vigenciaInicio: pag.vigenciaInicio || null,
    vigenciaFim: pag.vigenciaFim || null,
    estornadoEm: pag.estornadoEm || null,
    checkoutUrl: pag.status === 'pending' && !expirado(pag) ? pag.checkoutUrl : null
  };
}

module.exports = function rotasInfinitepay({ db, authMiddleware, carregarAcessoTenant, log, getBaseUrl, infinitepay, ativarPorPagamento, reverterPorEstorno }) {
  db.pagamentos.ensureIndex({ fieldName: 'orderNsu', unique: true });
  db.pagamentos.ensureIndex({ fieldName: 'transactionNsu', unique: true, sparse: true });

  // Confirma um pedido local pela InfinitePay e aplica o plano uma única vez.
  // Retorna 'aplicado' | 'noop' | 'nao_pago' | 'conflito' | 'falha_aplicacao';
  // lança ErroInfinitepay em falha temporária (nada é alterado).
  async function confirmarPagamento(pag, transactionNsu, slug) {
    if (pag.status !== 'pending' || pag.aplicacaoStatus !== 'pending') return 'noop';

    const conf = await infinitepay.verificarPagamento({
      orderNsu: pag.orderNsu, transactionNsu, slug, valorCentavos: pag.valorCentavos
    });
    if (!conf.pago) {
      if (conf.motivo === 'valor_divergente' || conf.motivo === 'valor_pago_menor') {
        await log('alerta', `InfinitePay: pagamento com valor divergente (${conf.motivo}) pedido=${pag.orderNsu}`, null, pag.imobiliariaId);
      }
      return 'nao_pago';
    }

    const outro = await db.pagamentos.findOne({ transactionNsu, _id: { $ne: pag._id } });
    if (outro) {
      await log('alerta', `InfinitePay: transaction_nsu já usado no pedido ${outro.orderNsu}; pedido=${pag.orderNsu} não aplicado`, null, pag.imobiliariaId);
      return 'conflito';
    }

    const agora = new Date();
    let n;
    try {
      n = await db.pagamentos.update(
        { _id: pag._id, status: 'pending', aplicacaoStatus: 'pending' },
        { $set: { status: 'approved', aplicacaoStatus: 'processing', transactionNsu, invoiceSlug: slug,
          metodo: conf.metodo, parcelas: conf.parcelas || null, valorPagoCentavos: conf.valorPagoCentavos ?? null,
          aprovadoEm: agora.toISOString(), atualizadoEm: agora.toISOString() } });
    } catch (e) {
      if (e.errorType !== 'uniqueViolated') throw e;
      await log('alerta', `InfinitePay: transaction_nsu já usado em outro pedido; pedido=${pag.orderNsu} não aplicado`, null, pag.imobiliariaId);
      return 'conflito';
    }
    if (n !== 1) return 'noop';

    let vigencia;
    try {
      vigencia = await ativarPorPagamento(pag.imobiliariaId, pag, agora);
    } catch (e) {
      await db.pagamentos.update({ _id: pag._id }, { $set: { aplicacaoStatus: 'failed', atualizadoEm: new Date().toISOString() } });
      await log('erro', `InfinitePay: pagamento aprovado sem plano aplicado — reconciliação manual. pedido=${pag.orderNsu} (${e.message})`, null, pag.imobiliariaId);
      return 'falha_aplicacao';
    }
    const fim = new Date().toISOString();
    await db.pagamentos.update({ _id: pag._id }, { $set: {
      aplicacaoStatus: 'applied', planoAplicadoEm: fim, atualizadoEm: fim,
      vigenciaInicio: vigencia?.inicio || null, vigenciaFim: vigencia?.fim || null
    } });
    await log('pagamento', `Plano ${pag.planoNome} (${pag.periodicidade || 'mensal'}) aplicado por pagamento InfinitePay. pedido=${pag.orderNsu}`, null, pag.imobiliariaId);
    return 'aplicado';
  }

  // ── /api/pagamentos ──
  const pagamentos = express.Router();

  // Planos vendáveis com as condições calculadas no servidor (mesmas usadas
  // na cobrança). Anual só aparece quando o plano tem valorAnual válido.
  pagamentos.get('/planos', authMiddleware(['admin']), async (_req, res) => {
    try {
      const planos = await db.planos.find({ ativo: true });
      res.json(planos
        .map(p => ({ p, mensal: condicoesPlano(p, 'mensal'), anual: condicoesPlano(p, 'anual') }))
        .filter(x => x.mensal !== null)
        .sort((a, b) => a.mensal.valorCentavos - b.mensal.valorCentavos)
        .map(({ p, mensal, anual }) => ({
          _id: p._id, slug: p.slug, nome: p.nome, limite: p.limite, maxUsuarios: p.maxUsuarios,
          valorMensal: p.valorMensal, valorAnual: anual ? p.valorAnual : null,
          condicoes: { mensal, anual },
          parcelasSemJuros: infinitepay.parcelasSemJuros || 0
        })));
    } catch (e) {
      res.status(500).json({ erro: 'Erro interno.' });
    }
  });

  pagamentos.post('/criar', authMiddleware(['admin']), async (req, res) => {
    try {
      if (req.user.modoSuporte) return res.status(403).json({ erro: 'Compra de plano indisponível em modo suporte.' });
      const { imob, acesso } = await carregarAcessoTenant(req.user.imobiliariaId);
      if (!imob || acesso.statusEfetivo === 'suspenso' || acesso.statusEfetivo === 'desativado') {
        return res.status(403).json({ erro: acesso.motivo || 'Conta indisponível.' });
      }
      if (infinitepay.desativado) return res.status(503).json({ erro: MSG_DESATIVADO });
      if (!infinitepay.configurado) return res.status(503).json({ erro: 'Pagamento indisponível no momento.' });

      const { planoId } = req.body || {};
      const periodicidade = (req.body || {}).periodicidade === undefined ? 'mensal' : req.body.periodicidade;
      if (typeof planoId !== 'string' || !planoId) return res.status(422).json({ erro: 'Plano inválido.' });
      if (typeof periodicidade !== 'string' || !PERIODICIDADES[periodicidade]) return res.status(422).json({ erro: 'Periodicidade inválida.' });
      const plano = await db.planos.findOne({ _id: planoId });
      const cond = condicoesPlano(plano, periodicidade);
      if (cond === null) return res.status(422).json({ erro: 'Plano inválido.' });

      // Mesma compra ainda em aberto (mesmo plano, periodicidade e valor, link
      // válido): devolve o mesmo link — evita duas cobranças pagáveis.
      const agoraMs = Date.now();
      const abertos = await db.pagamentos.find({ imobiliariaId: imob._id, planoId: plano._id, status: 'pending', aplicacaoStatus: 'pending' });
      const reuso = abertos
        .filter(p => (p.periodicidade || 'mensal') === periodicidade && p.valorCentavos === cond.valorCentavos && p.checkoutUrl
          && p.validoAte && Date.parse(p.validoAte) - agoraMs > FOLGA_REUSO_MS)
        .sort((a, b) => b.criadoEm.localeCompare(a.criadoEm))[0];
      if (reuso) return res.json({ checkoutUrl: reuso.checkoutUrl, orderNsu: reuso.orderNsu, reaproveitado: true });

      const agora = new Date();
      const validoAte = new Date(agora.getTime() + VALIDADE_LINK_MS).toISOString();
      const pag = await db.pagamentos.insert({
        gateway: 'infinitepay',
        imobiliariaId: imob._id,
        usuarioId: req.user.userId,
        planoId: plano._id,
        planoSlug: plano.slug,
        planoNome: plano.nome,
        periodicidade,
        valorCentavos: cond.valorCentavos,
        valorOriginalCentavos: cond.valorOriginalCentavos,
        descontoCentavos: cond.descontoCentavos,
        parcelasSemJuros: periodicidade === 'anual' ? (infinitepay.parcelasSemJuros || 0) : 0,
        moeda: 'BRL',
        orderNsu: crypto.randomUUID(),
        checkoutUrl: null,
        metodo: null,
        status: 'pending',
        aplicacaoStatus: 'pending',
        validoAte,
        criadoEm: agora.toISOString(),
        atualizadoEm: agora.toISOString(),
        aprovadoEm: null
      });

      const base = getBaseUrl(req);
      let checkoutUrl;
      try {
        ({ checkoutUrl } = await infinitepay.criarLink({
          orderNsu: pag.orderNsu,
          valorCentavos: cond.valorCentavos,
          descricao: periodicidade === 'anual'
            ? `AGEMOB — Plano ${plano.nome} anual (12 meses)`
            : `AGEMOB — Plano ${plano.nome} (30 dias)`,
          redirectUrl: `${base}/checkout-resultado.html`,
          webhookUrl: `${base}/api/webhooks/infinitepay`,
          cliente: { nome: imob.nome, email: imob.email },
          validoAte,
          parcelasSemJuros: pag.parcelasSemJuros
        }));
      } catch (e) {
        await db.pagamentos.update({ _id: pag._id }, { $set: { status: 'canceled', atualizadoEm: new Date().toISOString() } });
        await log('erro', `InfinitePay: falha ao criar link pedido=${pag.orderNsu} (${e instanceof ErroInfinitepay ? e.detalhe : 'interno'})`, null, imob._id);
        return res.status(502).json({ erro: 'Falha ao iniciar pagamento. Tente novamente.' });
      }

      await db.pagamentos.update({ _id: pag._id }, { $set: { checkoutUrl, atualizadoEm: new Date().toISOString() } });
      await log('pagamento', `Pedido criado: ${pag.orderNsu} — ${plano.nome} ${periodicidade} — ${cond.valorCentavos} centavos`, null, imob._id);
      res.json({ checkoutUrl, orderNsu: pag.orderNsu });
    } catch (e) {
      res.status(500).json({ erro: 'Erro interno.' });
    }
  });

  // Histórico de pedidos do próprio tenant (mais recentes primeiro).
  pagamentos.get('/', authMiddleware(['admin', 'corretor']), async (req, res) => {
    try {
      const lista = await db.pagamentos.find({ imobiliariaId: req.user.imobiliariaId });
      res.json(lista.filter(p => p.status !== 'canceled' || p.aprovadoEm)
        .sort((a, b) => b.criadoEm.localeCompare(a.criadoEm)).slice(0, 50).map(resumoPedido));
    } catch (e) {
      res.status(500).json({ erro: 'Erro interno.' });
    }
  });

  // ── Super Admin ── (antes de /:orderNsu)
  pagamentos.get('/admin/lista', authMiddleware(['super_admin']), async (req, res) => {
    try {
      const filtro = {};
      if (typeof req.query.imobiliariaId === 'string' && req.query.imobiliariaId) filtro.imobiliariaId = req.query.imobiliariaId;
      const lista = await db.pagamentos.find(filtro);
      res.json(lista.sort((a, b) => b.criadoEm.localeCompare(a.criadoEm)).slice(0, 200)
        .map(p => ({ ...resumoPedido(p), imobiliariaId: p.imobiliariaId, transactionNsu: p.transactionNsu || null, aplicacaoStatus: p.aplicacaoStatus })));
    } catch (e) {
      res.status(500).json({ erro: 'Erro interno.' });
    }
  });

  // Estorno feito no app da InfinitePay: registra e retira o período concedido
  // por este pagamento (uma única vez). Não estorna dinheiro.
  pagamentos.post('/admin/:orderNsu/estorno', authMiddleware(['super_admin']), async (req, res) => {
    try {
      const { orderNsu } = req.params;
      if (!RE_UUID.test(orderNsu)) return res.status(404).json({ erro: 'Pedido não encontrado.' });
      const pag = await db.pagamentos.findOne({ orderNsu });
      if (!pag) return res.status(404).json({ erro: 'Pedido não encontrado.' });
      if (pag.status !== 'approved' || pag.aplicacaoStatus !== 'applied') return res.status(409).json({ erro: 'Só um pagamento aprovado e aplicado pode ser estornado.' });
      const agora = new Date().toISOString();
      const n = await db.pagamentos.update({ _id: pag._id, status: 'approved' },
        { $set: { status: 'refunded', estornadoEm: agora, estornadoPor: req.user.userId, atualizadoEm: agora } });
      if (n !== 1) return res.status(409).json({ erro: 'Pedido já alterado.' });
      const r = await reverterPorEstorno(pag.imobiliariaId, pag, new Date(agora));
      await log('pagamento', `Estorno registrado pelo Super Admin. pedido=${orderNsu}; vencimento=${r?.vencimento || '—'}`, null, pag.imobiliariaId);
      res.json({ ok: true, vencimento: r?.vencimento || null });
    } catch (e) {
      res.status(500).json({ erro: 'Erro interno.' });
    }
  });

  pagamentos.get('/:orderNsu', authMiddleware(['admin', 'corretor']), async (req, res) => {
    try {
      const { orderNsu } = req.params;
      if (!RE_UUID.test(orderNsu)) return res.status(404).json({ erro: 'Pedido não encontrado.' });
      let pag = await db.pagamentos.findOne({ orderNsu, imobiliariaId: req.user.imobiliariaId });
      if (!pag) return res.status(404).json({ erro: 'Pedido não encontrado.' });

      // Caminho B: a InfinitePay não consulta só por order_nsu; o retorno do
      // navegador traz transaction_nsu e slug, que só servem para perguntar.
      const { transaction_nsu: transactionNsu, slug } = req.query;
      if (pag.status === 'pending' && infinitepay.configurado
          && typeof transactionNsu === 'string' && RE_ID_EXTERNO.test(transactionNsu)
          && typeof slug === 'string' && RE_ID_EXTERNO.test(slug)) {
        try {
          await confirmarPagamento(pag, transactionNsu, slug);
        } catch (e) {
          if (!(e instanceof ErroInfinitepay)) throw e;
          await log('erro', `InfinitePay: payment_check indisponível (retorno) pedido=${orderNsu} (${e.detalhe})`, null, pag.imobiliariaId);
        }
        pag = await db.pagamentos.findOne({ _id: pag._id });
      }
      res.json({ status: statusPublico(pag), planoNome: pag.planoNome, periodicidade: pag.periodicidade || 'mensal', aprovadoEm: pag.aprovadoEm || null, vigenciaFim: pag.vigenciaFim || null });
    } catch (e) {
      res.status(500).json({ erro: 'Erro interno.' });
    }
  });

  // ── /api/webhooks ──
  // 2xx encerra a entrega; qualquer outro status faz a InfinitePay reenviar
  // (a doc recomenda 400). Só falha temporária pede reenvio.
  const webhooks = express.Router();

  webhooks.post('/infinitepay', async (req, res) => {
    // Desativado (homologação): nada é lido nem gravado.
    if (infinitepay.desativado) return res.sendStatus(503);
    const corpo = req.body && typeof req.body === 'object' ? req.body : {};
    const { order_nsu: orderNsu, transaction_nsu: transactionNsu, invoice_slug: slug } = corpo;
    if (typeof orderNsu !== 'string' || !RE_UUID.test(orderNsu)
        || typeof transactionNsu !== 'string' || !RE_ID_EXTERNO.test(transactionNsu)
        || typeof slug !== 'string' || !RE_ID_EXTERNO.test(slug)) {
      return res.sendStatus(200);
    }
    try {
      const pag = await db.pagamentos.findOne({ orderNsu });
      if (!pag) return res.sendStatus(200);
      if (!infinitepay.configurado) return res.sendStatus(503);
      await confirmarPagamento(pag, transactionNsu, slug);
      res.sendStatus(200);
    } catch (e) {
      await log('erro', `InfinitePay: webhook não processado pedido=${orderNsu} (${e instanceof ErroInfinitepay ? e.detalhe : 'interno'})`);
      res.sendStatus(400);
    }
  });

  return { pagamentos, webhooks };
};
