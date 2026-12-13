# AGEMOB — Backup e Recuperação

> **Situação (2026-11-22, Etapa 4C):** módulo completo, com destino **S3 compatível
> (Backblaze B2)**, testado só contra um **simulador S3 local**. **DESATIVADO por padrão**
> (`BACKUP_ATIVO` ausente). Nenhum bucket, conta ou credencial real foi criado ou configurado.
> Não ativar em produção antes de cumprir a seção 10.

---

## 1. Visão geral

```
server.js (processo único)
 ├─ middleware /api ── OperacoesCriticas: toda escrita (POST/PUT/PATCH/DELETE) é uma "concessão"
 ├─ middleware de erros (último) ── libera a concessão quando a exceção chega ao Express
 └─ BackupOrquestrador (a cada 60 min)
     0. checa o acesso ao destino (lista 1 objeto) ── destino fora do ar: falha sem fechar a porta
     1. fecha a porta → espera as concessões ativas (até 15 s) → copia SÓ as REFERÊNCIAS
        dos documentos de todas as coleções → reabre a porta (ms; medido: 330 ms com 1 milhão de docs)
     2. serializa o banco em fatias direto num gzip assíncrono; inventaria o storage (só stat)
     3. plano de integridade (banco ↔ arquivos ↔ Dossiês); estado transitório → repete
     4. lê arquivos novos/alterados (todos, na 1ª execução do dia) → confere stat + sha256
     5. cifra (X25519 + HKDF + AES-256-GCM) e envia cada arquivo UMA vez (nome = HMAC do sha256)
     6. cifra e envia banco + manifesto (gzip, autenticado por HMAC) por série
     7. relê cada objeto enviado e confere → só então grava o estado local
     8. avisa: log do sistema, heartbeat (sucesso/falha) e e-mail em falha
```

| Componente | Arquivo |
|---|---|
| Trava de operações críticas | `src/services/backup/OperacoesCriticas.js` |
| Captura (referências), serialização e inventário | `src/services/backup/BackupCaptura.js` |
| Integridade lógica | `src/services/backup/BackupIntegridade.js` |
| Criptografia autenticada | `src/services/backup/BackupCripto.js` |
| Destino em disco (testes e homologação local) | `src/services/backup/BackupDestino.js` |
| Destino S3 / Backblaze B2 | `src/services/backup/BackupDestinoS3.js` |
| Orquestração, agendamento, retentativas | `src/services/backup/BackupOrquestrador.js` |
| Restauração e verificação | `src/services/backup/BackupRestauracao.js` |
| Integração, configuração e desligamento | `src/services/backup/index.js` |
| Scripts operacionais | `scripts/backup/gerar-chaves.js`, `scripts/backup/restaurar.js` |
| Testes | `tests/backup.test.js`, `tests/backup-s3.test.js`, `tests/backup-ponta-a-ponta.test.js` |
| Apoio dos testes (não executados como teste) | `tests/apoio/backup-ficticio.js`, `tests/apoio/simulador-s3.js` |

Integração no `server.js`, que é a única alteração fora do módulo:
- `require`;
- configuração e `app.use('/api', backup.middleware)` logo após os limitadores;
- `app.use(backup.middlewareErros)` no fim da cadeia;
- `backup.iniciar()` no `listen`;
- `backup.instalarDesligamentoSeguro({ servidorHttp })`.

Com o backup desligado, os middlewares só chamam `next()` e nenhum sinal é instalado.

Dependência: `@aws-sdk/client-s3@3.1161.0` (fixada, sem `^`), autorizada na Etapa 4C.

---

## 2. Decisões

### D1 — `getAllData()` sozinho NÃO garante consistência → trava de operações críticas

**Motivo:** a assinatura grava em várias etapas, com `await` entre elas: evidências, registro, PDF, `pdfPath`, Dossiê e `dossiePath`. O mesmo vale para cadastro de conta, créditos, logo e pagamentos.

**Decisão:**
- Toda requisição de escrita em `/api` vira uma operação crítica.
- A captura fecha a porta: novas escritas esperam, mas não são recusadas. Ela aguarda as escritas em andamento terminarem.
- A concessão é liberada quando:
  - o handler chama `res.end()` (fim da resposta, e não o evento `close`, que dispara quando o cliente desconecta com o handler ainda gravando);
  - a exceção chega ao Express (middleware de erros).
- A reentrância é tratada por `AsyncLocalStorage`.

**Mapeamento:**
- Todas as rotas ativas gravam antes de responder.
- `routes/webhooks.js` (Mercado Pago) responde antes de gravar, mas **não está montado**. Se for montado, o processamento após a resposta precisa usar `backup.operacoes.executar('webhook_mp', fn)`.
- O `GET /api/boletos` e as rotas GET do OAuth gravam uma coleção por vez, de forma atômica.

**Defesa em profundidade:** uma autorização assinada há menos de 10 minutos sem PDF ou Dossiê aborta a execução.

### D2 — Documentos conferidos contra o stat e o sha256

- Os arquivos são lidos depois da captura, com conferências de três tipos:
  - **tamanho e mtime** contra o inventário (`arquivo_instavel` → a execução é repetida);
  - **sha256** gravado no banco (evidências) ou no `hashes.json`, cujo vínculo com o banco também é conferido (Dossiê e PDF);
  - **estrutura** `%PDF-` … `%%EOF` (PDF sem Dossiê).
- Uma divergência deixa o backup `divergente`: ele não conta como concluído, o alerta dispara e os marcadores de série não avançam.
- **Verificação completa diária:** a primeira execução do dia relê todos os arquivos.

### D3 — Recuperação criptográfica sem expor a chave privada

- O servidor tem **só a chave pública**.
- A chave privada é um PKCS#8 cifrado com senha. Uma chave em claro é recusada.
- A senha é digitada sem eco ou lida do stdin. **Nunca** por argumento nem por variável de ambiente.
- Cada manifesto leva um **HMAC com a chave de índice**. A restauração exige essa chave e recusa:
  - manifestos forjados por quem tem só a chave pública;
  - objetos trocados de lugar (o AAD da cifra inclui o nome lógico);
  - objetos que não correspondem ao sha256 declarado.

### D4 — Pacote de confiança (chaves públicas históricas e raízes TSA)

- Cada manifesto carrega só material público: as chaves Ed25519 confiáveis dos Dossiês (atual e históricas), as chaves observadas nos próprios Dossiês e os certificados de `TSA_TRUSTED_ROOTS`.
- Uma chave observada fora da lista confiável vira pendência, com alerta.
- A restauração grava `confianca/dossie-chaves-publicas.pem`, já no formato de `DOSSIE_TRUSTED_PUBLIC_KEYS`.

### D5 — Outras decisões

| # | Decisão |
|---|---|
| D5.1 | Destino em disco local recusado em produção e dentro do STORAGE_DIR |
| D5.2 | Estado incremental em `STORAGE_DIR/backups/estado.json`. Se for perdido, a próxima execução faz verificação completa e reaproveita os objetos remotos. |
| D5.3 | Retenção da série horária: **72 h** (aprovada provisoriamente na Etapa 4C) |
| D5.4 | Erro de configuração nunca derruba o servidor: o backup fica desligado e o código vai para o log. |
| D5.5 | Falhas transitórias só alertam após 3 seguidas. As demais (destino, cripto, estado, integridade) alertam na hora. |

### D6 — Correções da revisão de segurança (Etapa 4C)

| # | Problema confirmado | Correção | Teste de regressão |
|---|---|---|---|
| D6.1 | Exceção depois de a resposta começar: o Express destrói o socket sem `res.end()`. A concessão ficava presa até 10 min e os backups eram adiados. | Middleware de erros libera na hora. Fechamento sem resposta libera após uma carência de 150 s (acima do timeout máximo da TSA, 120 s). | middleware: exceções… / conexão fechada sem resposta… |
| D6.2 | Captura serializava tudo **com a porta fechada e o event loop parado**. Medido com 192 MB: 6 a 75 s de bloqueio e +804 MB de memória. | Sob a porta só se copiam **referências**. O NeDB nunca altera documentos no lugar: `model.modify` faz cópia e o índice troca a referência. A serialização vem depois, em fatias, direto num gzip assíncrono. **Medido: porta 330 ms, maior bloqueio 29 ms, +121 MB.** | captura: só referências… |
| D6.3 | O inventário do storage (stat síncrono) também era feito com a porta fechada. | Assíncrono e fora da porta. Arquivo sem referência criado depois da captura fica para o próximo backup, para não pegar gravação de uma operação nova. | arquivo sem referência criado depois… |
| D6.4 | O `requestTimeout` do handler HTTP do SDK não era aplicado: um provedor lento travaria o backup (medido: 78 s). | Prazo total por comando com `abortSignal` (padrão 120 s). | S3: provedor fora do ar, conexão recusada e timeout… |
| D6.5 | `NoSuchBucket` (status 404) era classificado como objeto inexistente. | A regra específica foi testada antes do 404 genérico. | S3: credenciais inválidas… / classificação… |
| D6.6 | HEAD com credencial errada devolve 403 sem corpo e não distingue credencial de permissão. O destino fora do ar fechava a porta à toa. | Checagem prévia (`verificarAcesso`, lista 1 objeto) antes de fechar a porta, com código preciso. | S3: credenciais inválidas… |
| D6.7 | Escrita de banco/manifesto repetida pelo SDK após perda da resposta podia falhar com 412. | `objeto_ja_existe` em banco/manifesto: relê e compara byte a byte (idempotente). Outro conteúdo vira `objeto_conflitante_no_destino`. | S3: resposta perdida após gravar… |
| D6.8 | Manifesto forjado e comprimido poderia ser uma bomba de descompressão, porque é decifrado antes do HMAC. | Limite de 256 MiB descomprimidos para manifesto. O banco só é aberto depois do HMAC. | criptografia: bomba de descompressão… |
| D6.9 | Falha do notificador (log/heartbeat) transformava um backup bem-sucedido em falha. | O notificador nunca altera o resultado. | — (revisão de código) |
| D6.10 | SIGTERM: o encerramento não era testável, e uma falha no meio podia impedir a saída. | `instalarDesligamentoSeguro` com o backup e as operações em paralelo. **Sempre sai** em até `timeout + folga` (25 + 3 s, abaixo dos ~30 s do Render). | SIGTERM: espera a operação… |
| D6.11 | Restauração com credencial de leitura errada aparecia como "objeto ausente". | Códigos `destino_*` também na restauração | S3: credenciais inválidas… |

### D7 — Proteção dos documentos citados pelos backups (Etapa 4E)

**Problema:** cada documento vai uma única vez para `arquivos/` (nome = conteúdo) e recebia trava de 30 dias só no envio, mas todo manifesto cita **todos** os documentos e fica guardado por 3, 35, 84 ou 365 dias (política provisória). Depois de 30 dias, quem controlasse a conta poderia apagar um documento e deixar backups preservados irrestauráveis.

**Regra:** o manifesto da série S de uma execução iniciada em T só é gravado se **todo** documento citado estiver travado até pelo menos **T + dias(S) + folga** (folga padrão 2 dias).

| # | Como | Teste |
|---|---|---|
| D7.1 | Passo 6b do orquestrador: para cada documento cuja trava conhecida (`estado.json` → `retencoes`) não cobre a série mais exigente da execução, ou que acabou de ser gravado, `garantirRetencao` **lê** a trava (`GetObjectRetention`), **estende** se for menor (`PutObjectRetention`) e **relê** para confirmar. Até 8 em paralelo, fora da trava de operações. | retenção: cada manifesto só é gravado… |
| D7.2 | **Nunca reduz:** só pede data maior que a atual; mantém o modo do objeto; nunca envia bypass de governance (a chave também não tem `bypassGovernance`). Sem leitura, o provedor recusa o pedido menor e nada é gravado sem proteção. | retenção: nunca reduz… / (destino) estende sem reduzir… |
| D7.3 | **Falha não vira backup válido:** série sem proteção confirmada não grava manifesto nem é marcada no estado (tenta de novo na próxima execução) e gera alerta `retencao_insuficiente` (`serie:codigo`). Se nenhuma série ficar protegida, a execução falha. | retenção: falha ao estender… |
| D7.4 | **Documento ausente/oculto no destino:** sai do estado local, é relido e reenviado com a trava que já tinha (nunca menos); na verificação diária o reenvio acontece na mesma execução. | retenção: documento oculto… |
| D7.5 | **Prazo só do necessário:** documento que deixa de ser citado não é mais estendido (a trava termina ~367 dias — 365 + 2 de folga — após o último mensal que o citou). Ao estender, vai ao menos até o prazo de `arquivos` (30 dias), para a série horária não reabrir a trava a toda hora. | retenção: restaurações das 4 séries… |
| D7.6 | `PutObjectRetention` exige checksum: o `x-amz-checksum-crc32` que o SDK enviaria é trocado por `Content-MD5` (aceito pelo B2 também com Object Lock). | (destino) … Content-MD5 |
| D7.7 | Manifesto registra `protecao: { modo, exigidaAte, verificada }`. | retenção: cada manifesto só é gravado… |
| D7.8 | Interrupção (SIGTERM) durante a extensão não altera o estado; a execução seguinte conclui. | retenção: interrupção durante a extensão… |

**Custo:** armazenamento zero a mais (`arquivos/` já não tem regra de exclusão). Chamadas: cerca de 1 leitura + 1 extensão por documento por mês (na virada do mês), mais 1 leitura por documento novo.

**Exige** `readFileRetentions` na chave do servidor (chave v4, ainda não criada) e `BACKUP_S3_VERIFICAR_RETENCAO=true`, obrigatório em produção.

**Revisados sem problema:**
- O middleware não bloqueia requisições indefinidamente: a espera de cada uma é limitada pela drenagem (15 s) mais a captura (ms). Uma concessão vazada só adia backups, e o teste prova isso.
- Concorrência entre assinatura, pagamento e backup: teste HTTP com 32 requisições simultâneas e 5 backups; todo manifesto restaurado é coerente.
- Manifestos: sigilo (cifra), autenticidade (HMAC) e vínculo ao nome (AAD).
- Recuperação após falha remota: objetos já enviados são reaproveitados, e o estado só avança com o manifesto conferido.

---

## 3. Variáveis de ambiente

| Variável | Obrigatória | Descrição |
|---|---|---|
| `BACKUP_ATIVO` | — | `true` liga. Ausente = desligado. |
| `BACKUP_DESTINO` | sim | `s3` (produção) ou `sistema_arquivos` (só fora de produção) |
| `BACKUP_CHAVE_PUBLICA` | sim | PEM X25519 (aceita `\n` escapado) |
| `BACKUP_CHAVE_INDICE` | sim | 64+ caracteres hexadecimais (segredo; cópia no cofre) |
| `BACKUP_S3_ENDPOINT` | s3 | `https://s3.<regiao>.backblazeb2.com` (https obrigatório em produção) |
| `BACKUP_S3_REGIAO` | s3 | Ex.: `us-west-004` |
| `BACKUP_S3_BUCKET` | s3 | Nome do bucket |
| `BACKUP_S3_CHAVE_ID` | s3 | keyID da application key do B2 |
| `BACKUP_S3_SEGREDO` | s3 | applicationKey (segredo) |
| `BACKUP_S3_OBJECT_LOCK` | s3 (produção) | `GOVERNANCE` ou `COMPLIANCE`. **Obrigatório em produção.** |
| `BACKUP_S3_LOCK_DIAS_{HORARIO,DIARIO,SEMANAL,MENSAL,ARQUIVOS}` | — | Retenção por prefixo. Padrão 3 / 35 / 84 / **365** / 30 (política provisória, seção 4.1). Máximo 3653. Prazo maior só por variável e com aval jurídico. Os prazos das séries também definem até quando os documentos citados ficam travados (D7); `ARQUIVOS` é a trava mínima de um documento. **Uma trava pode ser estendida depois, nunca encurtada: comece com prazos curtos.** |
| `BACKUP_S3_VERIFICAR_RETENCAO` | s3 (produção) | `true` relê a trava de cada documento depois de estendê-la (exige `readFileRetentions` na chave). **Obrigatório em produção.** |
| `BACKUP_S3_LOCK_FOLGA_DIAS` | — | Margem somada ao prazo de cada série na proteção dos documentos. Padrão 2, máximo 30. |
| `BACKUP_S3_ESCRITA_CONDICIONAL` | — | `true` envia `If-None-Match: *` (ativar só se a homologação provar o suporte no B2) |
| `BACKUP_S3_CHECKSUM_SHA256` | — | `true` envia `x-amz-checksum-sha256` (idem) |
| `BACKUP_DESTINO_DIR` | sistema_arquivos | Pasta do destino local (fora do STORAGE_DIR) |
| `BACKUP_HEARTBEAT_URL` | recomendada | URL https do monitor (sucesso faz POST na URL; falha faz POST em `/fail`). Com `BACKUP_ATIVO=true` e configuração inválida, o servidor também faz POST em `/fail` (e envia o e-mail de alerta) já na subida, só com o código do erro. |
| `BACKUP_EMAIL_ALERTA` | recomendada | E-mail para falhas (via Brevo) |
| `BACKUP_INTERVALO_MIN` / `BACKUP_ATRASO_INICIAL_S` / `BACKUP_DRENAGEM_S` | — | Padrão 60 / 120 / 15 |
| `BACKUP_ESTADO` | — | Padrão `STORAGE_DIR/backups/estado.json` |
| `BACKUP_INTERVALO_TESTE_MS` | — | Só para testes; ignorada em produção |

---

## 4. Layout no bucket e retenção

```
arquivos/<HMAC(sha256)>.agbk           documentos cifrados, um objeto por conteúdo
horario/banco/<instante>_<id>.agbk     banco (gzip + cifra)
horario/manifestos/<instante>_<id>.agbk
diario/…  semanal/…  mensal/…          mesma estrutura, 1ª execução do período (fuso de Brasília)
```

| Prefixo | Object Lock (por objeto, no envio) | Regra de ciclo de vida do bucket (configurar no B2) |
|---|---|---|
| `horario/` | 3 dias | ocultar após 3 dias, apagar ocultos após 1 dia |
| `diario/` | 35 dias | ocultar após 35 dias, apagar ocultos após 1 dia |
| `semanal/` | 84 dias | ocultar após 84 dias, apagar ocultos após 1 dia |
| `mensal/` | 365 dias (provisório, seção 4.1) | ocultar após **365** dias, apagar ocultos após 1 dia (**a regra hoje configurada no B2 é 1.826: ajustar antes da ativação**) |
| `arquivos/` | 30 dias no envio; **estendida** até a data exigida pelos manifestos que citam o documento (D7) | **nenhuma** (documentos permanecem) |
| `homologacao/` | 1 dia (só testes) | **nenhuma** (remoção manual pelo painel) |

O servidor **não apaga nada**: o módulo não tem operação de exclusão (há teste para isso) e a credencial não deve ter essa permissão.

### 4.1 Política de retenção provisória (aprovada em 2026-11-22)

| Série | Trava (Object Lock, GOVERNANCE) | Armazenamento (regra de ciclo de vida) |
|---|---|---|
| horário | 3 dias | 3 dias + 1 para apagar ocultos |
| diário | 35 dias | 35 dias + 1 |
| semanal | 84 dias | 84 dias + 1 |
| mensal | **365 dias** | **365 dias + 1** |
| documentos (`arquivos/`) | até o prazo da série mais longa que os cita + 2 dias de folga (até ~367 dias após o último mensal que os citou) | sem regra: permanecem até uma limpeza controlada futura (a definir) |

- **Trava ≠ armazenamento:** a trava é o mínimo em que nada pode ser apagado; quem apaga são as regras de ciclo de vida (séries) ou uma limpeza manual (documentos).
- **5 anos não é presumido como exigência legal.** Prazos maiores dependem de parecer jurídico/LGPD e entram por `BACKUP_S3_LOCK_DIAS_*`; aumentar vale para os próximos backups e a proteção estende os documentos no mensal seguinte. Reduzir vale só para os próximos backups: travas já aplicadas não encurtam (sem a Master Key).
- **Registro excluído no AGEMOB** continua nas cópias do banco até a mais longa expirar (~12 meses). **Documento excluído** deixa de ser estendido; o objeto só sai do bucket por limpeza controlada.
- O padrão do código é o da tabela: a ausência de variável **nunca** aplica 1.826 dias (teste "retenção padrão").

---

## 5. Gerar as chaves (máquina do responsável, nunca no Render)

```
node scripts/backup/gerar-chaves.js --saida <pasta-nova>
```

O script pede a senha duas vezes, sem eco, e grava três arquivos:

- `backup-chave-privada.pem`: vai para o cofre offline, em 2 cópias.
- `backup-chave-publica.pem`: vai para `BACKUP_CHAVE_PUBLICA`.
- `backup-chave-indice.txt`: vai para `BACKUP_CHAVE_INDICE` **e** para o cofre.

A senha fica num cofre separado da chave privada. Depois de copiar os arquivos, apague a pasta.

---

## 6. Restauração

### 6.1 Ensaio isolado (homologação, mensal)

```
node scripts/backup/restaurar.js --origem-s3 <config-s3.json> \
     --chave-privada <backup-chave-privada.pem> --chave-indice <backup-chave-indice.txt> \
     --alvo <pasta-nova> [--manifesto <chave>|ultimo] [--serie diario]
node scripts/backup/restaurar.js --origem-s3 <config-s3.json> --listar [--serie mensal]
```

O `config-s3.json` fica fora do repositório, com permissão restrita, e usa uma chave **só de leitura**:

```json
{ "endpoint": "https://s3.<regiao>.backblazeb2.com", "regiao": "<regiao>", "bucket": "<bucket>", "chaveId": "<id>", "segredo": "<segredo>" }
```

Para um destino local, use `--origem <pasta>` no lugar de `--origem-s3`.

O comando gera `<alvo>/data`, `<alvo>/storage` e `<alvo>/confianca/` (chaves públicas, raízes TSA e relatório). O código de saída é 0 só quando a verificação passa.

Depois, suba o AGEMOB apontando `DATA_DIR` e `STORAGE_DIR` para o alvo, com `DOSSIE_TRUSTED_PUBLIC_KEYS` igual ao conteúdo de `dossie-chaves-publicas.pem`, e confira `/api/validar/<codigo>` por amostragem.

### 6.2 Restauração em produção (roteiro; homologar antes)

1. Para um erro dos últimos 7 dias que afeta o disco inteiro, prefira o **snapshot do Render**.
2. Se não for o caso:
   1. Restaure localmente (6.1) e verifique.
   2. Coloque o serviço em manutenção (comando de início que responde 503 e não carrega o NeDB).
   3. Envie o resultado para `/var/data/restauracao-<data>`.
   4. Mova os dados atuais para `/var/data/pre-restauracao-<data>` (nada é apagado).
   5. Renomeie a pasta restaurada para o lugar definitivo.
   6. Ajuste `DOSSIE_TRUSTED_PUBLIC_KEYS`, volte o comando de início e faça o deploy.
3. A chave privada **não** vai para o Render.

---

## 7. Limitações conhecidas

| # | Limitação | Mitigação |
|---|---|---|
| L1 | O simulador S3 não verifica a assinatura SigV4 nem o comportamento exato do B2 (Object Lock real, `If-None-Match`, checksums). | Homologação contra um bucket B2 de teste (seção 9) |
| L2 | O banco comprimido e cada documento ficam inteiros em memória durante o envio (banco de 192 MB virou 34 MB comprimido; +121 MB de pico). | Envio multipart em streaming se o banco passar de ~1 GB. Monitorar `logs.db`. |
| L3 | A execução horária confia em tamanho e mtime para arquivos inalterados. | Verificação completa diária (teste dedicado) |
| L4 | A verificação Ed25519 e TSA não é refeita a cada backup. | A cadeia banco → `hashes.json` → componentes é conferida sempre. A verificação criptográfica completa roda na restauração, pelo próprio servidor (`/api/validar`). |
| L5 | Um objeto de arquivo que já existe no bucket não é baixado de novo para conferência. | GCM e sha256 na restauração. Ensaios mensais. A proteção (D7) lê a trava de cada documento na virada do mês e detecta documento ausente/oculto. |
| L6 | Durante a captura, as escritas esperam até 15 s no pior caso (drenagem). Na prática, só o tempo de copiar referências. | Medir na homologação com o volume real |
| L7 | Uma concessão vazada adia backups por até 150 s (fechada sem resposta) ou 10 min (cliente conectado sem resposta). | Log de aviso e checagem de invariantes |
| L8 | O SIGTERM real não foi exercitado (no Windows, `kill` encerra sem sinal). A lógica é testada com sinal simulado. | Testar um deploy no serviço de homologação do Render |
| L9 | Sem a escrita condicional, a imutabilidade depende de HEAD antes do PUT (há um único escritor). | Com versionamento e Object Lock, uma sobrescrita não destrói a versão anterior. Ativar `BACKUP_S3_ESCRITA_CONDICIONAL` se o B2 suportar. |
| L10 | No B2, `writeFiles` inclui **ocultar** arquivos (`b2_hide_file`). Uma chave de escrita vazada não apaga versões travadas, mas pode ocultá-las; o `restaurar.js` lista com `ListObjectsV2`, que não mostra ocultos. | As versões continuam no bucket e travadas. Recuperação: desfazer a ocultação com a chave mestra (painel) antes de restaurar. Monitorar a contagem de manifestos. |
| L11 | A homologação (`scripts/backup/homologar-b2.js`) usa o prefixo `homologacao/<execução>/` com trava uniforme de 1 dia (inclusive nas extensões); não exercita no B2 real os prazos por série (3/35/84/365/30 dias). | O mapeamento prefixo → dias é coberto pelos testes automatizados; conferir no painel no primeiro backup do serviço de homologação. |

---

## 8. Configurar o Backblaze B2 real (instruções; NÃO executadas)

1. **Conta e bucket** (painel do B2):
   - bucket **privado**, com **Object Lock habilitado na criação** (não dá para ligar depois) e versionamento;
   - criptografia do lado do servidor (SSE-B2) opcional, porque os dados já chegam cifrados;
   - região mais próxima disponível;
   - avaliar a transferência internacional na LGPD (jurídico).
2. **Regras de ciclo de vida** por prefixo, conforme a seção 4.
3. **Application key de escrita** (servidor), criada pela API `b2_create_key` v4 (o painel só oferece modelos prontos, sem escolher capacidades):
   - restrita ao bucket (`bucketIds` com um único ID), sem prefixo;
   - capacidades (chave **v4**, a criar): `listBuckets`, `listFiles`, `readFiles`, `writeFiles`, **`writeFileRetentions`** e **`readFileRetentions`**;
   - `listBuckets` é necessária no B2: sem ela, HEAD/GET de objeto inexistente respondem 403 "Cannot access bucket" em vez de 404, e o envio falha (comprovado com a chave v2; a v3 tem as 5 primeiras e funciona, mas não relê travas);
   - `readFileRetentions` é necessária para **provar** a trava de cada documento (D7);
   - **sem** `deleteFiles`, `bypassGovernance`, `writeFileLegalHolds`, `writeBucketRetentions`, `shareFiles`, `writeKeys` ou qualquer `*Buckets`;
   - `writeFileRetentions` é **obrigatória**: o envio leva `ObjectLockMode` e `ObjectLockRetainUntilDate` por objeto, e o B2 exige essa capacidade para aplicar a retenção no upload. Ela não permite encurtar nem remover uma trava governance (isso exige `bypassGovernance`), e nenhuma trava compliance pode ser encurtada. Risco residual: com a chave vazada, alguém pode gravar lixo com trava longa → configurar **Caps & Alerts** de gasto no B2;
4. **Application key de leitura** (restauração): restrita ao bucket, com `listBuckets`, `listFiles`, `readFiles` e `readFileRetentions`. Guardada no cofre e nunca no Render.
5. **Chaves do backup:** gere conforme a seção 5.
6. **Monitor de heartbeat** (por exemplo, Healthchecks.io): período 1 h, tolerância 2 h, e-mail de alerta.
7. **Variáveis no serviço de HOMOLOGAÇÃO** (não em produção):
   - `BACKUP_DESTINO=s3`;
   - `BACKUP_S3_*` (com `BACKUP_S3_OBJECT_LOCK=GOVERNANCE` na homologação);
   - `BACKUP_CHAVE_PUBLICA`, `BACKUP_CHAVE_INDICE`;
   - `BACKUP_HEARTBEAT_URL`, `BACKUP_EMAIL_ALERTA`;
   - por último, `BACKUP_ATIVO=true`.
8. **Testes de compatibilidade com o B2** (ver 9.1). Se aprovados, considerar `BACKUP_S3_ESCRITA_CONDICIONAL=true` e/ou `BACKUP_S3_CHECKSUM_SHA256=true`.

---

## 9. Homologação

### 9.1 Compatibilidade com o B2 (bucket de teste)

Roteiro automatizado, só com dados fictícios e chaves descartáveis: `node scripts/backup/homologar-b2.js` (plano), `--ensaio-local` (sem rede) e `--enviar` (B2 real, credencial digitada sem eco, prefixo `homologacao/<execução>/`, GOVERNANCE 1 dia). Não apaga, não sobrescreve e não altera o bucket.

- [ ] Envio, leitura, listagem paginada e HEAD funcionam com o endpoint real (SigV4 aceito).
- [x] O B2 aceita `Content-MD5` e os cabeçalhos de Object Lock (homologado com a v3).
- [x] `listBuckets` é necessária (sem ela, 403 em HEAD/GET de objeto inexistente; v3 com `listBuckets` responde 404).
- [ ] Com a chave v4: `PutObjectRetention` (com `Content-MD5`, sem `x-amz-checksum-crc32`) e `GetObjectRetention` funcionam; a data estendida aparece no painel (`homologar-b2.js --enviar --verificar-retencao`).
- [ ] O Object Lock é aplicado por objeto: a retenção aparece no painel com a data certa por prefixo.
- [ ] A chave de escrita **não consegue** apagar, encurtar a retenção nem ignorar o modo governance (testar e registrar o erro).
- [ ] A chave de leitura não consegue gravar.
- [ ] Credencial errada, bucket errado e rede bloqueada geram os alertas certos.
- [ ] Testado se o B2 aceita `If-None-Match: *` e `x-amz-checksum-sha256`.

### 9.2 Restauração

- [ ] Restauração completa a partir do bucket de teste, com o tempo medido (RTO).
- [ ] Servidor de homologação sobe sobre os dados restaurados, e `/api/validar` dá válido por amostragem.
- [ ] Ensaio de restauração de uma série antiga (diário/semanal).
- [ ] Roteiro 6.2 executado num serviço de teste do Render, incluindo um deploy com SIGTERM durante um backup.

## 10. Condições antes de ativar em produção

- [ ] Seção 9 completa e registrada.
- [ ] Chave privada e senha do backup em 2 cofres. Chave de índice e chave de leitura no cofre. Histórico de chaves públicas do Dossiê registrado.
- [ ] Tempo de captura e memória medidos com volume realista no Render.
- [ ] Chave v4 (com `readFileRetentions`) criada, verificada e homologada; `BACKUP_S3_VERIFICAR_RETENCAO=true`.
- [ ] Prazos de retenção (`BACKUP_S3_LOCK_DIAS_*`) definidos com o jurídico **antes** da ativação: uma trava estendida não pode ser encurtada.
- [ ] Alerta de falha recebido (heartbeat e e-mail) num teste provocado.
- [ ] Revisão jurídica e de LGPD: prazo dos backups com dados pessoais (provisório: mensal 12 meses), eliminação diferida para pedidos de titulares, limpeza futura de `arquivos/` não citados e transferência internacional (bucket nos EUA).
- [ ] Regra de ciclo de vida do `mensal/` no Backblaze ajustada para 365 dias (+1 dia para apagar ocultos).
- [ ] Retenção horária de 72 h confirmada (hoje provisória).
- [ ] Snapshots do Render continuam ativos.
- [ ] Autorização explícita para o deploy com `BACKUP_ATIVO=true` em produção.


---

## 11. Ativação em produção no Render — roteiro (Bloco 2)

Preparado em 2026-12-13. **Nada aqui foi executado.** Cada etapa depende de autorização.

### 11.1 Pré-requisitos do serviço

- **Build:** precisa rodar `npm ci` (ou `npm install`). O `@aws-sdk/client-s3` não é versionado no Git; sem instalação, o backup com `BACKUP_DESTINO=s3` falha (o servidor continua de pé, porque o SDK só é carregado com o destino S3).
- **Node ≥ 20** (exigência do `@aws-sdk/client-s3`). Testes locais rodam em Node 24.
- **Disco persistente:** `DATA_DIR` e `STORAGE_DIR` no disco (`/var/data/data` e `/var/data/storage`, a reconfirmar). O estado do backup fica em `STORAGE_DIR/backups/estado.json`, no mesmo disco.
- **Snapshots do Render** continuam ativos (primeira linha de recuperação para os últimos dias).

### 11.2 Variáveis (somente nomes)

| Grupo | Variáveis |
|---|---|
| Liga/desliga | `BACKUP_ATIVO` (**por último**) |
| Destino | `BACKUP_DESTINO=s3`, `BACKUP_S3_ENDPOINT`, `BACKUP_S3_REGIAO`, `BACKUP_S3_BUCKET`, `BACKUP_S3_CHAVE_ID`, `BACKUP_S3_SEGREDO` |
| Proteção | `BACKUP_S3_OBJECT_LOCK=GOVERNANCE`, `BACKUP_S3_VERIFICAR_RETENCAO=true` |
| Cifra | `BACKUP_CHAVE_PUBLICA`, `BACKUP_CHAVE_INDICE` |
| Alertas | `BACKUP_HEARTBEAT_URL`, `BACKUP_EMAIL_ALERTA` (usa `BREVO_API_KEY` e `BREVO_SENDER`, já usadas pelo AGEMOB) |
| Retenção | **não definir** `BACKUP_S3_LOCK_DIAS_*`: o padrão do código é a política aprovada (3/35/84/365, documentos 30 e estendidos) |
| Opcionais | `BACKUP_S3_ESCRITA_CONDICIONAL`, `BACKUP_S3_CHECKSUM_SHA256` só depois de homologados (seção 9.1) |

### 11.3 Verificações antes de ligar

1. **Pré-verificação** no shell do serviço, com as variáveis já configuradas e `BACKUP_ATIVO` ainda ausente:
   ```
   node scripts/backup/verificar-config.js --testar-conexao
   ```
   Aplica as regras de produção. Faz só leituras no bucket: um HEAD numa chave inexistente (espera 404), a listagem de `mensal/manifestos/` e a leitura da trava de um objeto existente (prova `readFileRetentions`). Imprime só nomes de variáveis, códigos e prazos. Código 0 = pode ativar.
2. **Backblaze (painel):** regra de ciclo de vida de `mensal/` em 365 dias (+1); Caps & Alerts de gasto; chave de escrita com as capacidades da seção 8.3 (inclui `readFileRetentions`).
3. **Monitor de heartbeat:** período 1 h, tolerância 2 h, alerta por e-mail.

### 11.4 Ativação e confirmação

1. Definir `BACKUP_ATIVO=true` e fazer o deploy manual (Auto-Deploy desligado).
2. No log da subida: `[backup] ativo (destino: s3, intervalo: 60 min)`. Se aparecer `DESATIVADO por configuracao invalida (<código>)`, o heartbeat recebe `/fail` e o e-mail de alerta sai na hora; corrigir a variável indicada.
3. O primeiro backup roda cerca de 2 min depois da subida (`BACKUP_ATRASO_INICIAL_S`). Conferir:
   - log `[backup] Backup integro: …`;
   - `GET /api/admin/backup/status` (Super Admin): `ultimoSucessoEm` preenchido, `ultimaExecucao.situacao = integro`, `seriesNaoProtegidas` vazio;
   - heartbeat verde no monitor;
   - no painel do B2: objetos em `horario/`, `diario/`, `semanal/`, `mensal/` e `arquivos/`, com trava GOVERNANCE nas datas esperadas.
4. **Desligar em emergência:** remover `BACKUP_ATIVO` e fazer o deploy. Nada é apagado no bucket.

### 11.5 Restauração isolada (comprovação, sem tocar em produção)

Na máquina do responsável, nunca no Render:

1. Criar `config-s3.json` fora do repositório com a **chave de leitura** (seção 6.1).
2. `node scripts/backup/restaurar.js --origem-s3 <config-s3.json> --listar --serie mensal`
3. `node scripts/backup/restaurar.js --origem-s3 <config-s3.json> --chave-privada <pem> --chave-indice <txt> --alvo <pasta-nova> --manifesto ultimo`. Saída 0 = verificação pós-restauração aprovada. Anotar o tempo (RTO).
4. Subir o AGEMOB localmente sobre a cópia: `DATA_DIR=<alvo>/data`, `STORAGE_DIR=<alvo>/storage`, `DOSSIE_TRUSTED_PUBLIC_KEYS` = conteúdo de `<alvo>/confianca/dossie-chaves-publicas.pem`, `PORT` livre, `BREVO_API_KEY` vazio e `INFINITEPAY_DESATIVADO=true` (nenhum e-mail ou cobrança sai da cópia).
5. Conferir `/api/validar/<codigo>` por amostragem (válido) e o login do Super Admin. A pasta restaurada contém dados pessoais reais: guardar como dado sensível e descartar só com autorização.
