# AGEMOB · Autorizações Imobiliárias Inteligentes

Sistema de captação e assinatura digital de Autorizações de Venda, integrado à **Clicksign (API v3 / Envelopes)**.

## Como rodar

```bash
npm install
npm start
# abra http://localhost:3000
```

Requer **Node.js 18+** (usa `fetch` nativo).

## Configurar a Clicksign

1. Na Clicksign, acesse **Configurações → API** e gere um **Access Token** (comece pelo ambiente Sandbox: https://sandbox.clicksign.com).
2. No AGEMOB, clique na engrenagem ⚙️ (canto superior direito) e informe:
   - **API Key** (Access Token)
   - **Ambiente**: Sandbox ou Produção
   - **Autenticação do signatário**: e-mail (padrão), WhatsApp ou SMS
3. Cadastre o **Webhook** na Clicksign (Configurações → Webhooks):
   - URL: `https://SEU_DOMINIO/api/webhook/clicksign`
   - Eventos: `sign`, `close`, `auto_close`, `refusal`, `cancel`, `deadline`
   - Copie o **HMAC Secret** gerado e cole nas Configurações do AGEMOB.
   - Para testes locais, exponha a porta com `ngrok http 3000` e use a URL gerada.

## Fluxo de assinatura

1. Corretor clica em **NOVA CAPTAÇÃO** e preenche proprietário, imóvel e valor.
2. O sistema gera automaticamente a Autorização de Venda (PDF com todas as cláusulas: 365 dias, renovação automática, aviso de 30 dias, comissão de 6%, exclusividade).
3. Ao clicar em **Enviar para Assinatura**, o servidor:
   - gera o PDF e salva em `storage/originais/`;
   - cria o envelope na Clicksign, anexa o documento (base64), adiciona o signatário, define os requisitos (assinar + autenticação), ativa o envelope e dispara a notificação por e-mail.
4. O proprietário recebe o link e assina.
5. O webhook atualiza o status automaticamente: **Aguardando Assinatura → Visualizado → Documento Assinado** (ou Recusado/Cancelado). O PDF assinado e o certificado são baixados para `storage/assinados/`.

## Status

Rascunho · Aguardando Assinatura · Visualizado · Assinado · Recusado · Cancelado

## Segurança

- API Key e HMAC Secret ficam **somente no servidor** (banco `data/config.db` ou `.env`); o frontend recebe apenas a chave mascarada.
- Webhook validado por **HMAC SHA-256** (header `Content-Hmac`) com comparação em tempo constante.
- Todas as chamadas à API são validadas; falhas de comunicação retornam erro tratado e são gravadas em `data/logs.db` (consulta em `GET /api/logs`).

## Estrutura

```
agemob/
├── server.js              # API REST + webhook + indicadores
├── services/clicksign.js  # Integração Clicksign v3 (envelopes)
├── services/pdf.js        # Geração da Autorização de Venda (pdfkit)
├── public/index.html      # Frontend (painel, captação, configurações)
├── data/                  # Banco NeDB (autorizações, config, logs)
├── storage/originais/     # PDFs gerados
└── storage/assinados/     # PDFs assinados + certificados
```

## Planos e pagamentos (InfinitePay)

- **Preços:** fonte única em `db.planos` (`valorMensal`, `valorAnual` = total dos 12 meses). Tabela padrão e reajustes versionados em `src/services/planos/TabelaPrecos.js` (aplicados uma vez na subida, só em planos com o preço anterior). Edição pelo Super Admin vale só para novas contratações e renovações.
- **Mensal:** um pagamento libera 30 dias. **Anual:** um único pagamento do total libera 12 meses; o comprador escolhe Pix ou cartão em até 12x sem juros (taxa absorvida pelo AGEMOB) no checkout da InfinitePay. Limites de autorizações são sempre mensais (zeram no dia 1º).
- **Confirmação:** só por `POST /payment_check` da InfinitePay (o webhook não é assinado e só dispara a consulta). Plano, periodicidade e valor vêm sempre do servidor.
- **Estorno/cancelamento:** feitos no app da InfinitePay; o Super Admin registra o estorno no AGEMOB (🧾 Pagamentos → ↩), o que retira o período concedido.
- **Lembretes:** assinaturas anuais recebem e-mail 30, 15 e 7 dias antes e no dia do vencimento (requer `BREVO_API_KEY`/`BREVO_SENDER`). Sem renovação ou cobrança automática.

| Variável | Uso |
|---|---|
| `INFINITEPAY_API_KEY`, `INFINITEPAY_HANDLE` | Credenciais (obrigatórias em produção) |
| `INFINITEPAY_PARCELAS_SEM_JUROS` | 0–12, **padrão 12** (decisão aprovada em 2026-12-14): no plano anual o AGEMOB absorve a taxa das parcelas (`assured_installments`) e o cliente paga 12x sem juros. O mensal nunca absorve. `0` desliga e as páginas deixam de anunciar "sem juros". **Custo:** até ~16,66% em 12x (ex.: Start anual R$ 382,80 → líquido R$ 319,03, simulação na conta real). |
| `INFINITEPAY_DESATIVADO` | `true` desliga o gateway (homologação) |
