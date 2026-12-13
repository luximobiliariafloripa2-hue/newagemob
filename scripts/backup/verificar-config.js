#!/usr/bin/env node
'use strict';

/**
 * Pré-verificação da configuração do backup ANTES de ligar BACKUP_ATIVO.
 * Roda no shell do serviço (Render) com as mesmas variáveis de ambiente.
 *
 * Uso:
 *   node scripts/backup/verificar-config.js                  # só valida as variáveis (sem rede)
 *   node scripts/backup/verificar-config.js --testar-conexao # + 1 HEAD e 1 listagem no bucket (somente leitura)
 *
 * Valida com as regras de PRODUÇÃO (Object Lock e releitura de retenção
 * obrigatórios, destino local recusado), independentemente de NODE_ENV.
 * Não grava, não apaga e não altera nada no bucket nem no disco.
 * Imprime só nomes de variáveis, códigos e prazos — nunca valores secretos.
 * Código de saída 0 = pronto para ativar; 1 = há problemas.
 */

const crypto = require('crypto');
const { lerConfiguracao } = require('../../src/services/backup');

const OBRIGATORIAS = ['BACKUP_DESTINO', 'BACKUP_CHAVE_PUBLICA', 'BACKUP_CHAVE_INDICE', 'BACKUP_S3_ENDPOINT', 'BACKUP_S3_REGIAO',
  'BACKUP_S3_BUCKET', 'BACKUP_S3_CHAVE_ID', 'BACKUP_S3_SEGREDO', 'BACKUP_S3_OBJECT_LOCK', 'BACKUP_S3_VERIFICAR_RETENCAO'];
const RECOMENDADAS = ['BACKUP_HEARTBEAT_URL', 'BACKUP_EMAIL_ALERTA', 'BREVO_API_KEY', 'BREVO_SENDER'];
const POLITICA = { HORARIO: 3, DIARIO: 35, SEMANAL: 84, MENSAL: 365, ARQUIVOS: 30 };

async function main() {
  const env = process.env;
  const problemas = [], avisos = [];
  const presente = (n) => !!(env[n] || '').trim();

  console.log('Variáveis obrigatórias:');
  for (const n of OBRIGATORIAS) console.log(`  ${presente(n) ? 'ok      ' : 'AUSENTE '} ${n}`);
  console.log('Variáveis recomendadas (alertas):');
  for (const n of RECOMENDADAS) console.log(`  ${presente(n) ? 'ok      ' : 'ausente '} ${n}`);
  for (const n of OBRIGATORIAS) if (!presente(n)) problemas.push(`${n}_ausente`);
  if (!presente('BACKUP_HEARTBEAT_URL')) avisos.push('sem heartbeat: falha silenciosa só seria notada por e-mail');
  if (presente('BACKUP_EMAIL_ALERTA') && !(presente('BREVO_API_KEY') && presente('BREVO_SENDER'))) avisos.push('BACKUP_EMAIL_ALERTA sem Brevo configurada: e-mail de alerta não sai');
  if ((env.BACKUP_DESTINO || '').trim() !== 's3') problemas.push('BACKUP_DESTINO_deve_ser_s3');
  if ((env.BACKUP_S3_OBJECT_LOCK || '').trim().toUpperCase() !== 'GOVERNANCE') avisos.push('BACKUP_S3_OBJECT_LOCK diferente de GOVERNANCE (política aprovada)');
  if (env.BACKUP_ATIVO === 'true') avisos.push('BACKUP_ATIVO já está true neste ambiente');

  console.log('Retenção (dias; padrão = política aprovada):');
  for (const [serie, padrao] of Object.entries(POLITICA)) {
    const bruto = (env[`BACKUP_S3_LOCK_DIAS_${serie}`] || '').trim();
    const efetivo = bruto ? Number(bruto) : padrao;
    console.log(`  ${serie.padEnd(9)} ${String(efetivo).padStart(4)}${bruto ? ' (variável)' : ' (padrão)'}${efetivo !== padrao ? '  ≠ política aprovada' : ''}`);
    if (efetivo !== padrao) avisos.push(`retenção ${serie} ${efetivo} ≠ ${padrao}: travas não podem ser encurtadas depois`);
  }

  let cfg = null;
  if (!problemas.length) {
    try {
      // Regras de produção sempre; nenhum valor de variável é impresso.
      // Exceção só para os testes automatizados (simulador S3 em http local):
      // exige NODE_ENV=test explícito; em qualquer outro caso, regras de produção.
      const regras = env.NODE_ENV === 'test' && env.BACKUP_PREFLIGHT_SIMULADOR === 'true' ? 'development' : 'production';
      cfg = lerConfiguracao({ ...env, NODE_ENV: regras }, { storageBase: env.STORAGE_DIR || require('path').join(__dirname, '..', '..', 'storage') });
      console.log('Configuração: válida pelas regras de produção.');
      console.log(`  Object Lock: ${cfg.destino.retencao ? cfg.destino.retencao.modo : 'DESLIGADO'}; releitura da trava: ${cfg.destino.retencao && cfg.destino.retencao.verificavel ? 'sim' : 'não'}`);
      console.log(`  Intervalo: ${Math.round(cfg.intervaloMs / 60000)} min${(env.BACKUP_ESTADO || '').trim() ? '; arquivo de estado personalizado (BACKUP_ESTADO)' : '; estado em STORAGE_DIR/backups/estado.json (disco persistente)'}`);
    } catch (e) {
      problemas.push(e.codigo || 'configuracao_invalida');
    }
  }

  if (cfg && process.argv.includes('--testar-conexao')) {
    // Somente leitura: HEAD de uma chave que não existe (espera 404; 403 indica
    // chave sem listBuckets ou sem acesso ao bucket) e listagem de manifestos.
    const sonda = `homologacao/sonda-inexistente-${crypto.randomBytes(8).toString('hex')}.agbk`;
    try {
      const existe = await cfg.destino.existe(sonda);
      console.log(`Conexão: HEAD respondeu ${existe ? 'EXISTENTE (inesperado)' : '404 como esperado'} — credenciais e endpoint aceitos.`);
      const manifestos = await cfg.destino.listar('mensal/manifestos/');
      console.log(`Conexão: listagem ok (${manifestos.length} manifesto(s) mensal(is) já no bucket).`);
      // readFileRetentions (obrigatória com BACKUP_S3_VERIFICAR_RETENCAO): lê a
      // trava de um objeto existente — manifesto mensal ou, antes do primeiro
      // backup, um objeto da homologação. Leitura apenas.
      const alvo = manifestos[0] || (await cfg.destino.listar('homologacao/'))[0];
      if (!alvo) {
        avisos.push('nenhum objeto no bucket para provar readFileRetentions; confirmar no primeiro backup');
      } else {
        try {
          const ret = await cfg.destino.lerRetencao(alvo);
          console.log(`Conexão: leitura de retenção ok (modo ${ret.modo || 'sem trava'}) — chave tem readFileRetentions.`);
        } catch (e) {
          problemas.push(e.codigo === 'acesso_negado' ? 'chave_sem_readFileRetentions' : `retencao_${e.codigo || 'falhou'}`);
        }
      }
    } catch (e) {
      problemas.push(`conexao_${e.codigo || 'falhou'}`);
    }
  }

  if (avisos.length) { console.log('Avisos:'); for (const a of avisos) console.log(`  - ${a}`); }
  if (problemas.length) {
    console.log('PROBLEMAS (não ativar):');
    for (const p of [...new Set(problemas)]) console.log(`  - ${p}`);
    process.exitCode = 1;
  } else {
    console.log('PRONTO: a configuração permite ativar (BACKUP_ATIVO=true) — ativação só com autorização.');
  }
}

main().catch((e) => { console.error(`Falha inesperada (${e && e.codigo ? e.codigo : 'erro'})`); process.exitCode = 1; });
