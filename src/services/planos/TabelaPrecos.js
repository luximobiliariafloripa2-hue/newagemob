'use strict';

// Fonte única dos planos padrão, da tabela de preços vigente e do cálculo
// das condições de contratação (mensal ou anual).
//
// O preço cobrado vem SEMPRE de db.planos (valorMensal e valorAnual): checkout,
// landing, painel e Super Admin leem de lá, e o backend recalcula tudo pelas
// funções abaixo — nada vindo do navegador define valor. Este módulo:
//   - define os planos de uma instalação nova (seed);
//   - aplica, uma vez por versão, a tabela vigente em instalações existentes,
//     só em db.planos: valorMensal só troca se ainda for o da tabela anterior;
//     valorAnual só é preenchido onde ainda não existe (preço personalizado
//     pelo Super Admin é preservado);
//   - calcula valor, valor sem desconto, desconto e vigência de um plano.
// Assinaturas, pagamentos e pedidos nunca são tocados: cada pedido guarda o
// próprio valor (snapshot).

const TABELA_VIGENTE = {
  versao: '2026-12-planos-v3',
  precos: {
    start: { anterior: 29.90, novo: 39.90, anual: 382.80 },
    pro:   { anterior: 49.90, novo: 59.90, anual: 574.80 },
    prime: { anterior: 79.90, novo: 79.90, anual: 766.80 }
  }
};

const PERIODICIDADES = {
  mensal: { meses: null, dias: 30, rotulo: 'Mensal', vigencia: '30 dias' },
  anual:  { meses: 12, dias: null, rotulo: 'Anual',  vigencia: '12 meses' }
};

const tabela = (slug) => TABELA_VIGENTE.precos[slug];

// Planos de uma instalação nova. Trial e planos internos (Corporate,
// Enterprise, Unlimited) sem preço de venda: atribuídos pelo Super Admin.
const PLANOS_PADRAO = [
  { slug: 'trial',      nome: 'Trial',      limite: 1,   valorMensal: 0,                   maxUsuarios: 1,  ativo: true },
  { slug: 'start',      nome: 'Start',      limite: 10,  valorMensal: tabela('start').novo, valorAnual: tabela('start').anual, maxUsuarios: 1, ativo: true },
  { slug: 'pro',        nome: 'Pro',        limite: 25,  valorMensal: tabela('pro').novo,   valorAnual: tabela('pro').anual,   maxUsuarios: 6, ativo: true },
  { slug: 'prime',      nome: 'Prime',      limite: 40,  valorMensal: tabela('prime').novo, valorAnual: tabela('prime').anual, maxUsuarios: 11, ativo: true },
  { slug: 'corporate',  nome: 'Corporate',  limite: -1,  valorMensal: 0,                   maxUsuarios: -1, ativo: true },
  { slug: 'enterprise', nome: 'Enterprise', limite: 100, valorMensal: 0,                   maxUsuarios: -1, ativo: true },
  { slug: 'unlimited',  nome: 'Unlimited',  limite: -1,  valorMensal: 0,                   maxUsuarios: -1, ativo: true }
];

const CHAVE_CONFIG = 'tabela_precos_planos';

// Usuários por plano (gestor incluído): Start 1 (corretor autônomo, sem
// corretores adicionais); Pro 1 gestor + 5 corretores = 6; Prime 1 gestor +
// 10 corretores = 11. Vale para novas contratações e renovações: cada conta
// guarda o próprio limite (imobiliarias.maxUsuarios), como limiteAutorizacoes.
const USUARIOS_VIGENTES = {
  versao: '2026-12-usuarios-v1',
  planos: {
    start: { anterior: 1, novo: 1 },
    pro:   { anterior: 2, novo: 6 },
    prime: { anterior: 5, novo: 11 }
  }
};
const CHAVE_USUARIOS = 'limites_usuarios_planos';
const VALOR_MINIMO_CENTAVOS = 100;
const centavos = (v) => Math.round(Number(v) * 100);
const valido = (v) => typeof v === 'number' && Number.isFinite(v);

/**
 * Condições de contratação de um plano numa periodicidade, calculadas só a
 * partir do cadastro. null = não vendável nessa periodicidade.
 * @returns {null | { periodicidade, valorCentavos, valorOriginalCentavos, descontoCentavos, parcelaReferenciaCentavos, meses, dias, vigencia }}
 */
function condicoesPlano(plano, periodicidade = 'mensal') {
  const per = PERIODICIDADES[periodicidade];
  if (!per || !plano || plano.ativo !== true || plano.slug === 'trial') return null;
  if (!valido(plano.valorMensal)) return null;
  const mensal = centavos(plano.valorMensal);
  if (periodicidade === 'mensal') {
    if (mensal < VALOR_MINIMO_CENTAVOS) return null;
    return { periodicidade, valorCentavos: mensal, valorOriginalCentavos: mensal, descontoCentavos: 0,
      parcelaReferenciaCentavos: mensal, meses: null, dias: per.dias, vigencia: per.vigencia };
  }
  if (!valido(plano.valorAnual)) return null;
  const total = centavos(plano.valorAnual);
  // Anual vendável só com mensal vendável e total entre R$ 1,00 e 12 mensalidades.
  if (mensal < VALOR_MINIMO_CENTAVOS || total < VALOR_MINIMO_CENTAVOS || total > mensal * 12) return null;
  return { periodicidade, valorCentavos: total, valorOriginalCentavos: mensal * 12, descontoCentavos: mensal * 12 - total,
    parcelaReferenciaCentavos: Math.round(total / 12), meses: per.meses, dias: null, vigencia: per.vigencia };
}

/** Fim da vigência a partir de `base`: mensal +30 dias; anual +12 meses de calendário. */
function calcularVencimento(base, periodicidade) {
  const per = PERIODICIDADES[periodicidade] || PERIODICIDADES.mensal;
  const d = new Date(base.getTime());
  if (per.meses) {
    const dia = d.getUTCDate();
    d.setUTCDate(1);
    d.setUTCMonth(d.getUTCMonth() + per.meses);
    // 31/jan + 12 meses = 31/jan; 29/fev + 12 meses = 28/fev (sem estourar o mês).
    const ultimo = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
    d.setUTCDate(Math.min(dia, ultimo));
    return d;
  }
  return new Date(d.getTime() + per.dias * 86400000);
}

/**
 * Aplica TABELA_VIGENTE uma vez (marcador em db.config). Idempotente.
 * @returns {{ aplicada: boolean, alterados: string[], preservados: string[] }}
 */
async function aplicarTabelaPrecos(db, log = async () => {}) {
  const marcador = await db.config.findOne({ _key: CHAVE_CONFIG });
  if (marcador && marcador.valor === TABELA_VIGENTE.versao) return { aplicada: false, alterados: [], preservados: [] };

  const alterados = [], preservados = [];
  for (const [slug, { anterior, novo, anual }] of Object.entries(TABELA_VIGENTE.precos)) {
    const plano = await db.planos.findOne({ slug });
    if (!plano) continue;
    const set = {};
    const atual = centavos(plano.valorMensal);
    if (atual !== centavos(novo)) {
      if (atual === centavos(anterior)) set.valorMensal = novo;
      else preservados.push(`${slug}:mensal`);
    }
    if (plano.valorAnual === undefined || plano.valorAnual === null) set.valorAnual = anual;
    if (!Object.keys(set).length) continue;
    // Condição no próprio update: só troca se o preço mensal ainda é o lido.
    const n = await db.planos.update({ _id: plano._id, valorMensal: plano.valorMensal },
      { $set: { ...set, atualizadoEm: new Date().toISOString() } });
    if (n === 1) alterados.push(...Object.keys(set).map(c => `${slug}:${c === 'valorMensal' ? 'mensal' : 'anual'}`));
  }
  await db.config.update({ _key: CHAVE_CONFIG },
    { _key: CHAVE_CONFIG, valor: TABELA_VIGENTE.versao, atualizadoEm: new Date().toISOString() }, { upsert: true });
  if (alterados.length || preservados.length) {
    await log('admin', `Tabela de preços ${TABELA_VIGENTE.versao}: alterados [${alterados.join(',')}]`
      + (preservados.length ? `; preservados (preço personalizado) [${preservados.join(',')}]` : ''));
  }
  return { aplicada: true, alterados, preservados };
}

/**
 * Aplica USUARIOS_VIGENTES uma vez (marcador em db.config). Idempotente.
 * Ordem: 1) cada conta existente sem limite próprio recebe o limite do plano
 * que tem HOJE (contratos ativos não mudam retroativamente); 2) só então o
 * plano passa ao novo limite — e só se ainda tiver o limite anterior (valor
 * personalizado pelo Super Admin é preservado).
 */
async function aplicarLimitesUsuarios(db, log = async () => {}) {
  const marcador = await db.config.findOne({ _key: CHAVE_USUARIOS });
  if (marcador && marcador.valor === USUARIOS_VIGENTES.versao) return { aplicada: false, contas: 0, alterados: [], preservados: [] };

  const planos = await db.planos.find({});
  const porId = new Map(planos.map(p => [p._id, p]));
  let contas = 0;
  for (const imob of await db.imobiliarias.find({})) {
    if (Number.isInteger(imob.maxUsuarios)) continue;
    const atual = porId.get(imob.planoId);
    const limite = Number.isInteger(atual && atual.maxUsuarios) ? atual.maxUsuarios : 1;
    contas += await db.imobiliarias.update({ _id: imob._id, maxUsuarios: { $exists: false } }, { $set: { maxUsuarios: limite } });
  }
  const alterados = [], preservados = [];
  for (const [slug, { anterior, novo }] of Object.entries(USUARIOS_VIGENTES.planos)) {
    const plano = planos.find(p => p.slug === slug);
    if (!plano || plano.maxUsuarios === novo) continue;
    if (plano.maxUsuarios !== anterior) { preservados.push(slug); continue; }
    const n = await db.planos.update({ _id: plano._id, maxUsuarios: anterior },
      { $set: { maxUsuarios: novo, atualizadoEm: new Date().toISOString() } });
    if (n === 1) alterados.push(`${slug}:${anterior}→${novo}`);
  }
  await db.config.update({ _key: CHAVE_USUARIOS },
    { _key: CHAVE_USUARIOS, valor: USUARIOS_VIGENTES.versao, atualizadoEm: new Date().toISOString() }, { upsert: true });
  if (contas || alterados.length || preservados.length) {
    await log('admin', `Limites de usuários ${USUARIOS_VIGENTES.versao}: ${contas} conta(s) com limite contratado preservado; planos alterados [${alterados.join(',')}]`
      + (preservados.length ? `; preservados (valor personalizado) [${preservados.join(',')}]` : ''));
  }
  return { aplicada: true, contas, alterados, preservados };
}

module.exports = {
  TABELA_VIGENTE, PERIODICIDADES, PLANOS_PADRAO, CHAVE_CONFIG,
  USUARIOS_VIGENTES, CHAVE_USUARIOS,
  aplicarTabelaPrecos, aplicarLimitesUsuarios, condicoesPlano, calcularVencimento
};
