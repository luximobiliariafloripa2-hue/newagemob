'use strict';

// Lembretes de vencimento das assinaturas ANUAIS (Bloco 3): 30, 15 e 7 dias
// antes e no dia do vencimento, pelo e-mail já usado pelo AGEMOB (Brevo).
//
// - Só informa: nunca renova nem cobra (renovação é uma nova compra feita
//   pelo cliente no checkout).
// - Idempotente: cada marco é gravado na assinatura (lembretesVencimento)
//   SÓ depois do envio bem-sucedido; falha de e-mail tenta de novo na
//   próxima rodada. Um marco já ultrapassado não é enviado atrasado: vale
//   só o mais próximo do vencimento.
// - Chave do marco inclui a data do vencimento: renovação ou estorno que
//   mudam o vencimento recomeçam a série.

const MARCOS = [30, 15, 7, 0];
const DIA = 86400000;

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const dataBR = (d) => new Date(d).toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });
const chave = (marco, venc) => `d${marco}_${new Date(venc).toISOString().slice(0, 10)}`;

/** Marco a enviar agora (30|15|7|0) ou null. Puro. */
function marcoDevido(sub, agora = new Date()) {
  if (!sub || sub.periodicidade !== 'anual' || !sub.planoVencimento) return null;
  const venc = Date.parse(sub.planoVencimento);
  if (!Number.isFinite(venc)) return null;
  const restante = venc - agora.getTime();
  if (restante < -DIA) return null; // vencido há mais de 1 dia: nada a lembrar
  const dias = Math.max(0, Math.ceil(restante / DIA));
  const aplicaveis = MARCOS.filter(m => dias <= m);
  if (!aplicaveis.length) return null;
  const marco = Math.min(...aplicaveis);
  const enviados = sub.lembretesVencimento || {};
  return enviados[chave(marco, sub.planoVencimento)] ? null : marco;
}

function montarEmail({ nomeConta, planoNome, vencimento, marco, linkRenovacao }) {
  const quando = marco === 0 ? 'vence hoje' : `vence em ${marco} dias`;
  const assunto = `AGEMOB — sua assinatura anual ${quando}`;
  const texto = [
    `Olá, ${nomeConta}!`, '',
    `Sua assinatura anual do plano ${planoNome} ${quando} (${dataBR(vencimento)}).`,
    'Não há renovação automática nem cobrança sem a sua confirmação.',
    `Para renovar por mais 12 meses, acesse: ${linkRenovacao}`, '',
    'Equipe AGEMOB'
  ].join('\n');
  const html = `<!doctype html><html><body style="margin:0;background:#f5f6f8;font-family:Arial,Helvetica,sans-serif;color:#1d2939">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:32px 12px">
<table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:14px;overflow:hidden">
<tr><td style="background:#04273B;padding:20px 28px;color:#ffffff;font-size:20px;font-weight:700;letter-spacing:.5px">AGEMOB</td></tr>
<tr><td style="padding:28px">
<p style="margin:0 0 14px;font-size:16px">Olá, <b>${esc(nomeConta)}</b>!</p>
<p style="margin:0 0 14px;font-size:15px;line-height:1.6">Sua assinatura anual do plano <b>${esc(planoNome)}</b> <b>${esc(quando)}</b> — ${esc(dataBR(vencimento))}.</p>
<p style="margin:0 0 22px;font-size:14px;line-height:1.6;color:#475467">Não há renovação automática nem cobrança sem a sua confirmação. Para continuar criando autorizações sem interrupção, renove por mais 12 meses.</p>
<p style="margin:0 0 26px"><a href="${esc(linkRenovacao)}" style="display:inline-block;background:#C9A227;color:#04273B;text-decoration:none;font-weight:700;padding:12px 22px;border-radius:10px">Renovar assinatura anual</a></p>
<p style="margin:0;font-size:12px;color:#98a2b3">Você recebe este aviso por ser titular de uma conta AGEMOB.</p>
</td></tr></table></td></tr></table></body></html>`;
  return { assunto, texto, html };
}

/**
 * Uma rodada: envia os lembretes devidos. Nunca lança.
 * @returns {{ enviados: number, falhas: number }}
 */
async function executarLembretes({ db, enviarEmail, baseUrl, agora = new Date(), log = async () => {} }) {
  let enviados = 0, falhas = 0;
  let subs;
  try { subs = await db.subscriptions.find({ periodicidade: 'anual' }); } catch { return { enviados, falhas }; }
  for (const sub of subs) {
    const marco = marcoDevido(sub, agora);
    if (marco === null) continue;
    try {
      const imob = await db.imobiliarias.findOne({ _id: sub.imobiliariaId });
      if (!imob || imob.status === 'inativo' || imob.ativo === false) continue;
      // Só a assinatura vigente do tenant (a mais recente) recebe lembrete.
      const vigente = (await db.subscriptions.find({ imobiliariaId: sub.imobiliariaId }))
        .sort((a, b) => String(b.criadoEm || '').localeCompare(String(a.criadoEm || '')))[0];
      if (!vigente || vigente._id !== sub._id) continue;
      const titular = await db.usuarios.findOne({ imobiliariaId: sub.imobiliariaId, role: 'admin', ativo: { $ne: false } });
      const destino = titular?.email || imob.email;
      if (!destino) continue;
      const link = `${baseUrl}/checkout.html?plano=${encodeURIComponent(sub.planoSlug || '')}&periodo=anual`;
      const m = montarEmail({ nomeConta: imob.nome || titular?.nome || 'cliente', planoNome: sub.planoNome, vencimento: sub.planoVencimento, marco, linkRenovacao: link });
      await enviarEmail(destino, m.assunto, m.texto, m.html);
      const k = chave(marco, sub.planoVencimento);
      // Marca este e os marcos anteriores (não enviar atrasado depois).
      const set = {};
      for (const x of MARCOS.filter(x => x >= marco)) set[`lembretesVencimento.${chave(x, sub.planoVencimento)}`] = agora.toISOString();
      await db.subscriptions.update({ _id: sub._id }, { $set: set });
      await log('assinatura', `Lembrete de vencimento enviado (${marco} dias) — ${k}`, null, sub.imobiliariaId);
      enviados++;
    } catch {
      falhas++;
    }
  }
  return { enviados, falhas };
}

module.exports = { MARCOS, marcoDevido, montarEmail, executarLembretes };
