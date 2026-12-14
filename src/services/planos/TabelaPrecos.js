'use strict';

// Fonte única dos planos padrão e da tabela de preços vigente (Bloco 3).
//
// O preço cobrado vem SEMPRE de db.planos (checkout, landing e painel leem
// de lá). Este módulo só:
//   - define os planos criados numa instalação nova (seed);
//   - aplica, uma única vez por versão, o reajuste da tabela em instalações
//     existentes — só em db.planos e só quando o preço atual ainda é o da
//     tabela anterior (preço editado pelo Super Admin é preservado).
// Assinaturas, pagamentos e pedidos nunca são tocados: o valor de cada
// pedido é o snapshot gravado nele (valorCentavos).

const TABELA_VIGENTE = {
  versao: '2026-12-planos-v2',
  // Preço mensal (30 dias) por slug vendável; anterior = valor substituível.
  precos: {
    start: { anterior: 29.90, novo: 39.90 },
    pro:   { anterior: 49.90, novo: 59.90 },
    prime: { anterior: 79.90, novo: 79.90 }
  }
};

const preco = (slug) => TABELA_VIGENTE.precos[slug].novo;

// Planos de uma instalação nova. Trial e planos internos (Corporate,
// Enterprise, Unlimited) sem preço de venda: atribuídos pelo Super Admin.
const PLANOS_PADRAO = [
  { slug: 'trial',      nome: 'Trial',      limite: 1,   valorMensal: 0,              maxUsuarios: 1,  ativo: true },
  { slug: 'start',      nome: 'Start',      limite: 10,  valorMensal: preco('start'), maxUsuarios: 1,  ativo: true },
  { slug: 'pro',        nome: 'Pro',        limite: 25,  valorMensal: preco('pro'),   maxUsuarios: 2,  ativo: true },
  { slug: 'prime',      nome: 'Prime',      limite: 40,  valorMensal: preco('prime'), maxUsuarios: 5,  ativo: true },
  { slug: 'corporate',  nome: 'Corporate',  limite: -1,  valorMensal: 0,              maxUsuarios: -1, ativo: true },
  { slug: 'enterprise', nome: 'Enterprise', limite: 100, valorMensal: 0,              maxUsuarios: -1, ativo: true },
  { slug: 'unlimited',  nome: 'Unlimited',  limite: -1,  valorMensal: 0,              maxUsuarios: -1, ativo: true }
];

const CHAVE_CONFIG = 'tabela_precos_planos';
const centavos = (v) => Math.round(Number(v) * 100);

/**
 * Aplica TABELA_VIGENTE uma vez (marcador em db.config). Idempotente.
 * @returns {{ aplicada: boolean, alterados: string[], preservados: string[] }}
 */
async function aplicarTabelaPrecos(db, log = async () => {}) {
  const marcador = await db.config.findOne({ _key: CHAVE_CONFIG });
  if (marcador && marcador.valor === TABELA_VIGENTE.versao) return { aplicada: false, alterados: [], preservados: [] };

  const alterados = [], preservados = [];
  for (const [slug, { anterior, novo }] of Object.entries(TABELA_VIGENTE.precos)) {
    const plano = await db.planos.findOne({ slug });
    if (!plano) continue;
    const atual = centavos(plano.valorMensal);
    if (atual === centavos(novo)) continue;
    if (atual !== centavos(anterior)) { preservados.push(slug); continue; }
    // Condição no próprio update: só troca se o preço ainda é o anterior.
    const n = await db.planos.update({ _id: plano._id, valorMensal: plano.valorMensal },
      { $set: { valorMensal: novo, atualizadoEm: new Date().toISOString() } });
    if (n === 1) alterados.push(slug);
  }
  await db.config.update({ _key: CHAVE_CONFIG },
    { _key: CHAVE_CONFIG, valor: TABELA_VIGENTE.versao, atualizadoEm: new Date().toISOString() }, { upsert: true });
  if (alterados.length || preservados.length) {
    await log('admin', `Tabela de preços ${TABELA_VIGENTE.versao}: alterados [${alterados.join(',')}]`
      + (preservados.length ? `; preservados (preço personalizado) [${preservados.join(',')}]` : ''));
  }
  return { aplicada: true, alterados, preservados };
}

module.exports = { TABELA_VIGENTE, PLANOS_PADRAO, aplicarTabelaPrecos, CHAVE_CONFIG };
