# Falaí — Estado do projecto e próximos passos

> **Este é o ficheiro para ler no início de cada sessão.** Diz o que está feito,
> o que falta e por onde continuar. Actualizar no fim de cada sessão.
>
> Última actualização: **16/11/2026** (secção 3.7)
> Branch actual: `docs/deploy-guide` · Último commit: `077daf0`
> **Atenção: há trabalho não commitado** (ver secção 6).

---

## 1. Em uma linha

A plataforma (API, CRM, backoffice, workers, billing, campanhas, SMS, CRM,
relatórios) está construída e a funcionar. O que falta é **telefonia real**: o
motor Asterisk já regista e já consegue sair para a rede da ANGOVOIP, mas ainda
**não foi feita uma chamada de voz real com áudio nos dois sentidos**, e a **IA
ainda não fala nem ouve numa chamada SIP**.

Duas frentes abertas, por esta ordem:
1. **Chamada de teste real** pela ANGOVOIP (bloqueada por respostas deles + NAT).
2. **`externalMedia`** — a IA a falar e a ouvir. É o único bloqueio técnico real
   entre "fazemos chamadas" e "o produto funciona".

---

## 2. Decisão de arquitectura em vigor (não reabrir)

**O Falaí é apenas um cliente SIP da ANGOVOIP.** Fechado a 28/07/2026.

- A ANGOVOIP é dona da central: numeração, DIDs, encaminhamento, IVR, filas,
  tarifação de operador. Cada tenant tem **conta SIP própria** criada por eles
  (Cenário A, confirmado pelo IT deles).
- O **host SIP é público e partilhado** (`87.238.224.117:5060/UDP`) — só mudam
  utilizador e senha por cliente.
- O Falaí é dono da **IA, CRM, campanhas, SMS e relatórios**.
- O **softphone é da ANGOVOIP** (Linkus / o que eles desenvolverem). Fora do
  nosso âmbito: nada de WebRTC, app móvel ou push.
- **Mas continuamos a precisar de motor SIP próprio** (Asterisk em Docker) —
  porque a IA precisa de terminar RTP para falar com Deepgram/ElevenLabs. Isso
  não muda com nenhuma decisão de negócio.
- O que **desapareceu do âmbito**: toda a paridade com o Yeastar (IVR, filas,
  grupos de toque, voicemail, softphone próprio). Era o plano antigo.
- **Excepção (25/09/2026): o IVR voltou ao âmbito**, a pedido. Menus no CRM
  (Telefonia → IVR), saudação por TTS, DTMF encaminha para extensão, grupo ou
  submenu; rotas de entrada (DID → destino) também têm UI agora. Só no motor
  Asterisk. Código: `inboundCallRouter.service.ts` (secção IVR) e
  `routes/tenant/routing.ts` (`/tenant/routing/ivr`).

Documento de referência completo: `docs/AVALIACAO-MODELO-SIP-ANGOVOIP.txt`
(secções 9-C a 11 são as decisões actuais).

---

## 3. O QUE JÁ ESTÁ FEITO

### 3.1 Plataforma (Sprints 1–6 + módulos posteriores) — completo e testado

| Área | Estado |
|---|---|
| Monorepo pnpm (api, crm, backoffice, worker, db, providers, shared) | ✅ |
| Prisma + PostgreSQL + Redis + filas BullMQ | ✅ |
| Multi-tenant, auth, 2FA, roles, audit log | ✅ |
| Dois produtos: `VOICE_AI` e `CRM_BYO_PBX` (`Plan.productType`) | ✅ |
| Conversation engine (IA), agentes, prompts | ✅ |
| Campanhas — modo IA e modo `FIXED_SCRIPT` (TTS gerado 1x) | ✅ |
| Billing: modos por minuto / segundo / chamada + override por tenant | ✅ |
| ProxyPay, carteira, billing mensal | ✅ |
| API pública `/v1/*`, webhooks com retry, import async de contactos | ✅ |
| SMS (Futurix) — avulso + campanhas, credenciais/preço por tenant | ✅ |
| Chamadas de entrada: screen pop SSE + registo ao vivo | ✅ |
| Relatórios com export CSV/PDF | ✅ |
| i18n PT/EN/ZH no CRM | ✅ |
| Backoffice: planos, tenants, utilizadores do tenant, moderação, settings, API keys dos provedores (encriptadas em `SystemSetting`) | ✅ |
| Módulo Clínica (flag `clinicEnabled`, ficha em `Contact.attributes`) | ✅ |
| Guia de deploy em VPS | ✅ `DEPLOY.md` |

### 3.1c Canais de texto (WhatsApp, Telegram, widget web, email) — construído em 22/09

Plano em `docs/PLANO-CANAIS-TEXTO.md`. Fases 1–5 feitas + billing da fase 6.
Testado localmente: widget num site de terceiros, webhook Telegram (bot falso),
threading de email com mensagens cruas, caixa de entrada no CRM em tempo real.

- Schema: `Inbox`, `Conversation`, `Message`, `CannedResponse`;
  `Contact.phone` opcional + `email`/`telegramId`; `Agent.ttsVoiceId` opcional
  (chamadas de voz recusam agente sem voz); `Plan.pricePerTextMessageCents`;
  `TxType.TEXT_CHARGE`. Três migrações `20260922*`.
- Motor: `processTextTurn()` extraído do `TurnProcessor` (voz usa-o).
  Núcleo em `services/textChannels.service.ts`; email em `email.service.ts`.
- Rotas: `/tenant/inboxes`, `/tenant/conversations`, `/tenant/canned-responses`,
  `/webhooks/telegram/:inboxId`, `/public/chat/*` (widget em `apps/api/public/widget.js`),
  `/v1/conversations` (scopes `conversations:read|write`).
- CRM: `/inbox` (3 colunas) e `/inbox/settings` (canais + respostas rápidas).
  Backoffice: preço por resposta da IA no plano.

**WhatsApp Business** (Cloud API da Meta) acrescentado — ver plano. Falta: templates
(mensagens fora das 24 h), descarregar media, testar com número real.

**Falta:** testar com bot de Telegram real (precisa `PUBLIC_API_URL` em HTTPS) e
caixa IMAP/SMTP real; SPF/DKIM do domínio de envio; script de importação do
Hoory (precisa de um export real para mapear); métricas de texto nos relatórios;
`PER_CONVERSATION` (só há preço por resposta). Deploy: `PUBLIC_API_URL`,
`UPLOADS_DIR` (anexos, por omissão `apps/api/uploads`).

### 3.1d Funcionalidades por cliente — aplicadas na API (22/09)

Backoffice → **Funcionalidades**: matriz clientes × funcionalidades (grava por
célula). Desligado = some do CRM **e** a API responde 403 (`gateFeature` em
`index.ts`, `services/features.ts`). Funcionalidades novas nascem desligadas
(`inbox`); o plano continua a mandar (sem IA → sem agentes/campanhas; sem SMS
no plano → sem SMS). API_BYOM: UI desligada, API regida pelos scopes.

### 3.1b Terceiro produto: `API_BYOM` — construído em 21/08, por correr

O cliente liga-se **só por API**, tem o CRM dele e traz o **modelo dele**. O
Falaí fica com telefonia, STT, TTS, orquestração e o controlo. Documento de
integração pronto a entregar: `docs/API-BYOM.md`.

| Peça | Onde |
|---|---|
| Allowlist de IP por chave (`ApiKey.allowedCidrs`) | `services/ipAllowlist.ts`, `plugins/apiKeyAuth.ts` |
| `TRUSTED_PROXIES` — sem isto a allowlist é forjável por `X-Forwarded-For` | `config.ts`, `index.ts`, `DEPLOY.md` |
| Modelo do cliente (`TenantModel`, 3 protocolos, segredos encriptados) | `schema.prisma`, `services/modelResolver.service.ts` |
| Adaptador HTTP + anti-SSRF em 2 camadas (URL + `lookup` pós-DNS) | `packages/providers/src/llm/{RemoteModelAdapter,urlGuard}.ts` |
| Guardrails sobre a RESPOSTA (não sobre o prompt) | `services/guardrail.service.ts` |
| Moderação + kill switch (corta chamadas em curso) | `routes/admin/models-moderation.ts`, backoffice `/models` |
| API do cliente: modelos, agentes (escrita), simulador, uso, estado | `routes/v1/{models,agents,usage}.ts` |
| Chaves de API geridas pelo operador (o cliente não tem CRM) | `routes/admin/tenant-api-keys.ts` + aba no detalhe do tenant |
| Peering SIP por IP: trunk PEER sem auth, contexto de entrada por cliente | `asteriskRuntime.service.ts`, `callRouting.service.ts`, `inboundCallRouter.service.ts` |

**87 testes** (`apps/api`: ipAllowlist, guardrail, trunkPeering ·
`packages/providers`: urlGuard, safeLookup, RemoteModelAdapter). Typecheck limpo.

**Nunca correu contra base de dados** — ver secção 4.0.

### 3.2 Motor de telefonia Asterisk — verificado na máquina em 28/07

- ✅ `infra/asterisk/` — Docker, transportes, RTP, ARI, AMI. Contentor
  `falai-asterisk` a correr.
- ✅ **REGISTADO na ANGOVOIP** em `87.238.224.117:5060/UDP`, conta de teste
  `878007792000`. Latência ~220–260 ms.
- ✅ Portas RTP `10000-10100/udp` e `5060` mapeadas no Docker.
- ✅ `EXTERNAL_IP=102.130.202.155` preenchido em `infra/asterisk/.env` (resolve
  a causa nº1 de "áudio só num sentido").
- ✅ API ligada ao motor por **ARI** (único motor; o Yeastar global foi removido a 02/10/2026 — só resta no produto CRM_BYO_PBX); a aplicação
  `falai` aparece registada no Asterisk.
- ✅ `asteriskRuntime.service` gera a config PJSIP **global** a partir da BD e
  sincroniza por AMI; `asteriskStatus.service` lê estado.
- ✅ 5 extensões (1000–1004) na config, prontas para um softphone.
- ✅ `infra/asterisk/test-call.sh <numero>` — chamada de teste pelo ARI.
- ✅ Botão de chamada de teste no backoffice já passa pelo motor activo
  (`apps/api/src/routes/admin/test-call.ts` → `fastify.telephony.dial`).
- ✅ **Saída para a rede provada**: `INVITE → 401 → INVITE autenticado → 100
  Trying → 480` para número inválido. Autenticação e INVITE aceites pelo
  operador. O caminho de saída funciona.

### 3.3 Seis bugs corrigidos em 28/07 (contexto — nenhum era conhecido antes)

1. Snapshot por tenant apagava a config dos outros → passou a **global**.
2. Três reloads em rajada anulavam-se → **espaçados 2s**, falhas registadas.
3. `dial` marcava pela extensão de origem → passa pelo **endpoint do trunk**
   (cache 30s).
4. Dialplan usava trunk inexistente `@angovoip` → API gera
   `globals-falai.conf` com `TRUNK_ENDPOINT`/`TRUNK_USER` da BD.
5. Endpoints nomeados pelo número colidiam → nomeados pelo **utilizador SIP**.
6. Health check disparava reloads do motor → só confirma que o AMI responde.

### 3.4 Varredura de segurança/dinheiro (07/10, `feat/tickets`, por commitar)

- **Reservas de chamadas** persistidas em `Call.reservedCents`; `settleCall` e
  `releaseCallReservation` (packages/db) zeram-na de forma atómica — nunca há
  reembolso duplo. Devolvida no arranque da API (`releaseOrphanReservations`),
  na reconciliação de chamadas presas e em falhas de marcação.
- **Webhook do cliente (SSRF)**: só `https` (http fora de produção), sem
  localhost/IPs privados/link-local/metadata. Validado ao gravar (com DNS) e no
  envio (worker e `/webhook-test`, com o IP verificado no momento da ligação).
- **Campanhas**: `Campaign.pausedReason`; o carregamento ProxyPay só retoma as
  pausadas por `LOW_BALANCE`.
- **Widget**: email/telefone do visitante já não ligam a conversa a um Contact
  existente (ficam numa nota interna).
- **JWT do CRM**: utilizador e papel revalidados na BD a cada pedido.
- **SMS**: `SmsStatus.SENDING` (claim + reserva atómicos; órfãs no arranque →
  FAILED com saldo devolvido, sem reenvio); destinatários deduplicados por
  telefone; segmentos pelo GSM 03.38 real; 429/5xx/timeout com nova tentativa
  nas campanhas; enviar/campanhas só OWNER/ADMIN/MANAGER.
- **Webhook `/webhooks/sms`**: se `FUTURIX_SMS_WEBHOOK_SECRET` estiver definido
  (.env ou SystemSetting), o URL configurado na Futurix tem de ser
  `https://<api>/webhooks/sms?token=<segredo>`; sem ele aceita tudo como antes
  e a API avisa no arranque (`sms.webhook.no_secret`).
- **Migrações** `20260924130000_whatsapp_number_unique` e
  `20260925115900_drop_legacy_ivr` passaram a abortar com mensagem clara (números
  WhatsApp duplicados / tabelas IVR antigas com linhas). Nunca estiveram em
  `main`; o checksum mudou — numa BD onde já correram, actualizar o checksum em
  `_prisma_migrations` (sha256 do ficheiro) ou o `migrate dev` pede reset.
  Verificação manual antes do deploy:
  ```sql
  SELECT config->>'phoneNumberId', count(*) FROM "Inbox"
  WHERE channel='WHATSAPP' AND "deletedAt" IS NULL GROUP BY 1 HAVING count(*) > 1;
  ```

---

### 3.5 Relatórios, ASA, SLA e satisfação (13/10, `feat/tickets`, 4 commits) — por testar

- **SLA de voz**: limiar e meta por grupo; desistências curtas (5 s, configurável)
  fora do SLA e do abandono; ASA (antes "TME"), ASA 90 %, maior espera, por hora,
  mapa dia da semana × hora, SLA por dia contra a meta. Metas em
  `services/serviceTargets.ts` (Tenant.serviceTargets, JSON — sem migração).
- **Texto e tickets**: SLA da 1.ª resposta por canal; prazo dos tickets por
  prioridade (automático, recalcula se não foi escrito à mão), filtro
  "Atrasados", alertas `TEXT_SLA_BELOW`, `TICKET_DUE_SOON`, `TICKET_OVERDUE`.
- **Satisfação**: comentário nas notas 1–2 (SMS e texto), lista de negativas
  para a supervisão tratar, nota por agente, evolução diária, análise IA v3.
- **Excel**: todos os separadores dos Relatórios exportam e espelham o ecrã
  (Atendimento, Por agente, Por grupo, Recusas, Tipificação, Chamadas, Tempo
  dos agentes, Satisfação, Consolidado, Resumo); comparação com o período anterior.
- **Migrações novas (só aditivas)**: `20261013150000_sla_alert_types`,
  `20261013160000_csat_comment_review`.
- **Por fazer**: repor a BD de dev (ficou vazia a 13/10 — `migrate deploy` +
  seeds), arrancar a API (a porta 3000 estava ocupada pelo projecto ARA) e testar
  tudo no browser e no Excel. Página própria do agente não feita: o agente já vê
  os seus números (âmbito SELF) no separador Atendimento.

### 3.6 Fila de espera, callback e estados do agente (13–14/10, `feat/tickets`, commit 2966784) — por testar com chamadas reais

- **Fila real** (`inboundCallRouter.service.ts`, secção "Fila"): sem agente livre
  (em chamada, a tocar, pausa, pós-chamada, a tratar callback) quem liga espera
  com música e a chamada toca sozinha no primeiro que ficar livre, por ordem de
  chegada. `Tenant.queueConfig.maxWaitSecs` (0 = comportamento antigo).
- **Callback** (`callQueue.service.ts`): oferta por TTS ao fim de N s, tecla 1 =
  consentimento → `QueueCallback`. Despacho entrega ao primeiro agente livre
  (CRM aberto) por SSE; o popup do CRM liga sozinho pelo webphone em 10 s.
  "Não atendeu" volta à fila (5 min, máx. 3 tentativas).
- **Sinal**: cabeçalho `X-Falai-Queue-Wait` no INVITE → bip próprio, notificação
  do sistema e "Da fila · esperou m:ss" no webphone.
- **Estados do agente**: relatório de tempo com conversa/pós-chamada/disponível
  + linha do tempo por agente (`/tenant/reports/agent-states`). "PAUSE BREAK",
  "REMUP" etc. são motivos de pausa configuráveis.
- UI: Supervisão → separador Callbacks; Supervisão → Definições → Fila.
- Migração `20261013170000_call_queue_callback` aplicada na BD dev (13/10); por aplicar em produção (com backup).
- Limite: chamadas de saída do webphone não contam como "ocupado" nem como conversa.
- **Sinal de chamada na saída** do webphone (tom 425 Hz gerado no browser, `lib/ringtone.ts`).
- **TV da sala (`/wallboard`)**: ecrã inteiro escuro, 2 em 2 s — em espera/maior espera,
  atendidas, perdidas, SLA vs meta, ASA/TMA, callbacks, grelha de agentes por estado,
  fila ao vivo, ranking do dia (atendidas, TMA, CSAT), alertas. `?group=<id>` por sala.
  Rota `GET /tenant/supervision/wallboard` — **nunca devolve números de clientes**, só o
  nome do contacto. Entra com uma conta de supervisor da sala; fica fora do AppLayout
  (sem SSE) para não contar como agente ligado. Botão "Modo TV" na Supervisão.
- **Demo local**: `npx tsx --env-file=.env scripts/seed-atendimento.ts` (tenant Demo
  Company; contas `sala@`, `ana@`, `bruno@`, `carla@`, `delcio@`, `edna@demo.com`,
  password `Demo1234!`) + `DEMO_LIVE=1` no `.env` (só dev: `services/demoLive.ts` mostra
  as chamadas `demo-*` como ao vivo). Reiniciar a API **antes** do seed (o arranque fecha sessões abertas).

### 3.7 Auditor, auditoria com IA e fichas de recolha (16/11, `feat/tickets`, por commitar) — por testar com chamadas reais

Migração `20261116120000_auditor_qa_ai_contact_forms` (só aditiva), aplicada **só em dev**.

- **Papel `AUDITOR`**: vê tudo (âmbito ALL) e só escreve em `/tenant/qa/*`. A regra
  está em `plugins/tenantAuth.ts`, como a do VIEWER. Atribuível pelo gestor e no backoffice.
- **Auditoria com IA** (`services/qaAi.service.ts`): transcreve a gravação com o
  Deepgram (`transcribeFile`, com separação de oradores) e guarda-a em `Call.transcript`.
  Depois o Claude preenche a grelha e fica uma `QaEvaluation` `AI_DRAFT`, sem avaliador,
  que o agente não vê. O auditor revê e submete (`POST …/submit`) ou descarta (`DELETE`).
  Arranca sozinha no fim da gravação, por amostra (`Tenant.qaAiSamplePct`, grelha em
  `qaAiFormId`, configurada no CRM → Qualidade → Auditoria IA), ou à mão pelo botão
  "Auditar com IA" (detalhe da chamada e amostra). Cobra-se `Tenant.qaAiPricePerMinCents`
  por minuto de chamada (backoffice; por omissão 0), com `TxType QA_CHARGE`. O saldo é
  reservado antes e devolvido se a transcrição falhar.
- **Fichas de recolha** (`ContactForm`): o gestor cria-as em Supervisão → Fichas e o
  agente abre-as no painel da chamada (entrada e saída do webphone). Os valores vão
  para `Contact.attributes`, pela chave do campo, e para `Call.formData` quando a
  chamada é de entrada.
- Testado contra a API em dev: papéis, rascunho/submeter/descartar, visibilidade e
  validação da ficha. **Por testar**: Deepgram e Claude reais (o dev está em `AI_STUB_MODE`),
  com uma gravação verdadeira.
- Limites conhecidos (comentários `ponytail:`): as auditorias correm em fila em memória
  (perdem-se se a API reiniciar) e nas chamadas de saída não se guarda a cópia em `Call.formData`.
- **Melhorias (16/11, tarde)**, migração `20261116180000_qa_forms_improvements`, só em dev:
  - Ficha: tipos NIF/BI (só o formato; não há dígito de controlo publicado) e província
    (as 21, com município em texto livre), campos condicionais (`showIf`), ficha por grupo
    (`ContactForm.groupIds`). Abre já dentro do painel da chamada, com barra de progresso.
    Contactos → filtro "Incompletos em: ficha".
  - Qualidade: critérios em escala 1–5 e "Automático: ficha preenchida" (YES/NO pelo
    `Call.formData`). Separador "Por rever", ordenado por eliminatórios e notas mais baixas.
    O auditor revê com a gravação, a transcrição clicável, a ficha, as métricas e as
    divergências ficha↔conversa (vêm da IA). Métricas sem IA: fala por orador, maior
    silêncio, interrupções e palavras proibidas (`Tenant.qaForbiddenWords`). Relatório por
    critério e por semana. Alerta `QA_LOW_STREAK` quando há 3 avaliações seguidas abaixo de
    `Tenant.qaAlertThreshold`; fecha quando a última volta a passar.
  - **Add-on (17/11):** a auditoria com IA é a feature `qualityAi`, desligada por omissão e só
    válida com `quality`. Sem ela: `POST /tenant/qa/ai/calls/:id` dá 403, a auditoria automática
    não corre e o PUT das definições só grava palavras proibidas e alerta. Nos perfis de acesso
    segue o nível da Qualidade. Liga-se em backoffice → Funcionalidades.
  - **Deploy na VPS: seguir `docs/DEPLOY-QUALIDADE-IA.md`** (backup, migrações, gravações, backoffice, teste com trunk).
  - Modelos: a transcrição da auditoria usa o Deepgram **Nova-3** e o Claude passa a
    **Sonnet 5** (`AI_REPORT_MODEL`, que também serve a análise de relatórios), sem raciocínio
    (`thinking: disabled`). A IA das chamadas em tempo real continua no Nova-2.
  - Fora disto (ver resposta de 16/11): sugestões da IA em tempo real e modo bot (dependem do
    `externalMedia`), marcador progressivo/preditivo, sentimento, comentários com tempo.

### 3.8 Segurança do login (17/11, `feat/tickets`, commit c841d2a) — testado contra a API em dev

Migração `20261117090000_login_security` (só aditiva: `tokenVersion` em `TenantUser` e
`AdminUser`), aplicada **só em dev**. **Deploy: `docs/DEPLOY-SEGURANCA-LOGIN.md`.**

- Bloqueio por conta: 5 falhas → 15 min (Redis `login:fail:{tenant|admin}:{email}`), além do rate-limit por IP.
- Login responde igual e no mesmo tempo com email inexistente (hash descartável) e só
  diz "conta suspensa" depois da password certa.
- `tokenVersion` no JWT (`tv`), verificado em `verifyTenant`, `authenticate` e no SSE.
  Sobe ao mudar/redefinir password, repor 2FA e em `POST /…/auth/logout-all`.
- Segredo TOTP cifrado com `encryptSecret` (`ENCRYPTION_KEY`); os antigos cifram-se no arranque.
- 2FA obrigatória para admins e OWNER: o login devolve `setup` (QR) e a activação acontece
  no próprio `/2fa/verify`. Máx. 5 tentativas por sessão de 2FA; código não reutilizável.
  OWNER não a pode desligar; backoffice tem "Repor 2FA".
- Regras de password em `hashPassword` (todos os sítios passam por lá). `/tenant/auth/register` limitado a 5/h por IP.
- CSP e cabeçalhos: só documentados em `DEPLOY.md` §8 (nginx, começar em Report-Only).
- **Não feito:** token em cookie httpOnly (mudava API, CRM, backoffice, SSE e webphone);
  a CSP cobre o risco principal. Fluxo de admin testado só por typecheck, é igual ao do CRM.

### 3.9 Webphone do agente (03/12, `feat/v1-campaign-lifecycle-webhooks`, por commitar) — por testar no browser

Pedido do cliente (6 pontos):
1. **Câmara**: `ua.call()` sem `mediaConstraints` pedia vídeo → agora só áudio (`WebphoneContext.tsx`).
2. **Encontrar o número**: o painel do cliente abre também em chamadas sem perna (callback, PBX próprio) pelo número da sessão.
3. **Script de fala**: campo `script` na ficha (`ContactForm.script`, migração `20261203130000`). Texto com `{{chave}}`:
   preenchido → texto; vazio → caixa inline; `{{nome}}`, `{{agente}}`, `{{linha}}` só leitura. Grava pelo endpoint da ficha.
4. **Webphone minimizado**: botão «Minimizar» → cartão no canto inferior direito; painel/script em largura total.
5. **Linha da chamada**: o router manda `X-Falai-Line` (nome da rota de entrada · DID); faixa azul grande no webphone.
6. **Ticket → email**: `ExtensionGroup.ticketEmail` (migração `20261203120000`), editável em Telefonia → Grupos. Ticket
   aberto na chamada herda o grupo da chamada. Envio por fila (`ticketEmail.service.ts`) pelo **SMTP da plataforma**:
   `SMTP_HOST/PORT/USER/PASS/FROM` no `.env` — **por configurar na VPS**, sem isso só fica um aviso no log.

## 4. O QUE FALTA FAZER

### 4.0 API_BYOM — validar contra base de dados (fazer primeiro, é rápido)

Todo o produto foi escrito sem a base de dados de pé (a porta 5435 do `.env`
está ocupada pelo `facilita_postgres` de outro projecto). **Duas migrações por
aplicar:**

```bash
docker compose up -d          # subir o Postgres do Falaí
pnpm --filter @falai/db exec prisma migrate deploy
```

Depois, percorrer `docs/API-BYOM.md` de fio a pavio com `curl` — se o documento
não chegar sozinho para um cliente se integrar, não está pronto. Verificar em
particular:

- [ ] chave com `allowedCidrs` → 200 de dentro, 403 de fora + `SystemEvent`
- [ ] registar modelo → testar → simular → submeter → aprovar → chamada real
- [ ] endpoint que devolve lixo → guardrail corrige e conta
- [ ] endpoint desligado → ouve-se a frase de recurso, não silêncio
- [ ] bloquear o modelo com uma chamada a decorrer → corta no turno seguinte

### 4.0b Buracos conhecidos do API_BYOM

- [ ] **Peering SIP nunca foi testado com um PBX a sério.** O código está feito
      (endpoint PEER sem auth, `type=identify match=<ip>`, contexto
      `from-peer-<tenantId>`, `Stasis(falai,inbound,${EXTEN},<tenantId>)`), mas
      só se prova com uma central do outro lado. Depende de 4.3.
- [ ] **Sem UI no backoffice para criar um trunk de cliente.** A API já aceita
      `tenantId` em `POST /admin/trunks`; a página de Trunks ainda não o
      oferece. Até lá, provisiona-se por `curl`.
- [ ] **Corte imediato só nesta instância** — `invalidateModel` é memória do
      processo. Com mais do que uma API, as outras cortam quando a cache de 30s
      expirar. Resolve-se com um PUBLISH no Redis (já existe no projecto).
- [ ] **Sem UI para a lista global de frases proibidas** — o guardrail lê
      `GUARDRAIL_BANNED_PHRASES` de `SystemSetting`, mas o backoffice não tem
      campo para a editar. Enquanto assim for, essa regra está sempre vazia.

### 4.1 BLOQUEADO — respostas a pedir à ANGOVOIP

Sem isto não há chamada de teste válida. **Enviar isto primeiro.**

- [ ] Formato do número a marcar: `9XXXXXXXX`, `244XXXXXXXXX` ou `+244...`?
      (configurável em `ASTERISK_DIAL_FORMAT`, sem tocar no código)
- [ ] Caller ID a apresentar nesta conta de teste (`ASTERISK_CALLER_ID`)
- [ ] A conta de teste tem saldo/permissão para chamadas reais para telemóvel?
- [ ] O IP `102.130.202.155` precisa de entrar em allowlist deles?
- [ ] Há DID atribuído a esta conta, para testar entrada? (opcional agora)
- [ ] A mesma conta SIP pode estar registada em dois sítios em simultâneo
      (softphone deles + Falaí)? **Recomendação: pedir conta SIP dedicada ao
      Falaí por cliente**, separada das pessoas — o robô nunca rouba chamadas e
      o consumo fica separado na factura deles.

### 4.2 NOSSO LADO — rede (~1 hora)

- [ ] Abrir no router `5060/udp` e `10000-10100/udp` para esta máquina.
      Nota: testar o áudio primeiro — há servidores com RTP simétrico que se
      safam sem isto. Ajustar só se falhar.

### 4.3 Chamada de teste, por esta ordem

- [ ] a) Marcar `600` no softphone (Zoiper/Linphone na extensão 1000) — teste
      de eco, valida áudio local nos dois sentidos, não gasta minutos.
- [ ] b) Chamada entre duas extensões locais — valida encaminhamento.
- [ ] c) **Chamada real para um telemóvel** — o teste verdadeiro, sai pela
      ANGOVOIP. Ouve-se dos dois lados? Atraso? Corta?
- [ ] d) Se houver DID: chamada de entrada de um telemóvel para o DID.
- [ ] e) Chamada originada pelo **Falaí** (botão do backoffice), não por um
      softphone — prova que a plataforma telefona. Código já existe; falta
      correr e confirmar.

### 4.4 `externalMedia` — a IA a falar e a ouvir  ⬅ **o bloqueio real**

Não existe nada disto ainda (`grep externalMedia` não devolve nada no código).

- [ ] Canal `externalMedia` no ARI para entregar RTP à API.
- [ ] Ligar o RTP de entrada ao **Deepgram** (transcrição em tempo real).
- [ ] Injectar o áudio da **ElevenLabs** de volta na chamada.
- [ ] Ligar ao conversation engine existente (já funciona, só falta o áudio).
- [ ] `AsteriskAdapter.uploadPrompt()` é um stub vazio — decidir se é preciso
      (o `playPrompt` já está implementado).

### 4.5 Depois disso (não perder de vista)

- [ ] **Endpoint global + conta SIP por tenant no backoffice** (secção 9-C.1 do
      AVALIACAO). Hoje cada tenant tem uma ficha de trunk inteira; passa a ser
      uma ligação global + 2-3 campos por cliente. É migração de BD — fazer
      quando a ANGOVOIP entregar as contas reais, aí já se sabe o formato.
- [ ] **Limpar a camada Yeastar de controlo de chamadas** (websocket, webhooks,
      dial — ~800 linhas). **NÃO apagar** `YeastarAdapter`+`pbxSync.service` na
      parte de **leitura de CDR**: é o que serve o produto `CRM_BYO_PBX` e a
      futura sincronização de histórico.
- [ ] **Histórico de chamadas feitas fora do Falaí** — congelado por decisão.
      Nem se apaga nem se constrói.
- [ ] Verificar que o reload automático por AMI chega sempre ao motor (foi
      corrigido, mas era um bug latente: mexer no backoffice podia não chegar).

---

## 5. Riscos assumidos

- **Dependência total da ANGOVOIP para a voz.** Mitigação barata e já em vigor:
  manter a camada `TelephonyProvider` genérica, para um dia ligar a outro
  operador sem refazer a plataforma.
- **Latência ~220–260 ms** de sinalização é aceitável para voz humana; **a
  vigiar quando a IA entrar** (soma-se ao tempo de STT+LLM+TTS).
- **A conta de teste é uma só.** O isolamento por tenant não foi provado com
  contas reais.

---

## 6. Branch `feat/canais-texto` (por fazer merge)

Dois commits: (a) `refactor: preparar o núcleo…` — mexe em código que já
corre (Contact.phone, ttsVoiceId, TurnProcessor, dispatcher, guardrail);
(b) `feat: canais de texto…` — só código novo. Se (b) der problemas, reverte-se
sozinho (as tabelas novas ficam vazias e inofensivas); (a) só se reverte com (b).

Antes do deploy: correr as 3 migrações `20260922*` numa cópia da base de
produção (Postgres ≥ 12 por causa do `ALTER TYPE … ADD VALUE`), `pnpm install`
(imapflow, mailparser, nodemailer), definir `PUBLIC_API_URL`; opcionais
`UPLOADS_DIR` e `WIDGET_JS_PATH`.

---

## 7. Comandos úteis

```bash
# Estado do registo SIP e dos endpoints
docker exec falai-asterisk asterisk -rx "pjsip show registrations"
docker exec falai-asterisk asterisk -rx "pjsip show endpoints"

# Recarregar config à mão (se o sync não chegar ao motor)
docker exec falai-asterisk asterisk -rx "pjsip reload"

# Chamada de teste pelo ARI, como a API faz
./infra/asterisk/test-call.sh 9XXXXXXXX

# Reiniciar o motor
docker compose -f infra/asterisk/docker-compose.yml restart
```

Config importante: `infra/asterisk/.env` (EXTERNAL_IP) e `.env` da raiz
(`ASTERISK_ARI_*` — obrigatório, `ASTERISK_AMI_*`,
`ASTERISK_DIAL_FORMAT`, `ASTERISK_CALLER_ID`).

**Regra de trabalho:** reiniciar sempre API/CRM/backoffice afectados depois de
mudar código, sem esperar que se peça.

---

## 8. Ficheiros de referência que ficam em `docs/`

| Ficheiro | Para quê |
|---|---|
| `ESTADO-E-PROXIMOS-PASSOS.md` | **este** — ponto de partida de cada sessão |
| `AVALIACAO-MODELO-SIP-ANGOVOIP.txt` | direcção em vigor, detalhe técnico e decisões datadas |
| `PLATAFORMA.md` | descrição de negócio dos dois produtos e arquitectura |
| `API-BYOM.md` | **entrega-se ao cliente** — integração por API com modelo próprio |
| `DADOS-CONEXAO-API-PROVIDER.txt` | dados de ligação do provedor |
| `../DEPLOY.md` | pôr a plataforma numa VPS |
| `../infra/asterisk/README.md` | operar o motor SIP |

**Eliminados em 29/07** por estarem fora da direcção actual:
- `PLANO-INDEPENDENCIA-PBX.txt` — plano de o Falaí ser central completa;
  substituído pelo modelo "cliente SIP" (o próprio AVALIACAO dizia que o
  substituía).
- `sip_trunk.md` — spec de paridade com o Yeastar (extensões, grupos, roles,
  rotas, IVR). Esse âmbito passou para a ANGOVOIP. Recuperável no git
  (`git show 7a668e3:docs/sip_trunk.md`).

`../melhorias.md` (módulo Clínica, já implementado e verificado) ficou na raiz —
é histórico de implementação concluída; podes apagar quando quiseres.
