# Pendências F2 — deploy, validação com credencial real e follow-ups

Registro do que **ainda precisa ser feito, implementado ou revisado** para as
fontes de dados e a leitura delas (F2-T1 → F2-T11) funcionarem de verdade fora do
ambiente de desenvolvimento.

Nada aqui é bug: é o que ficou **deliberadamente fora do escopo** dos cards ou o
que **não pôde ser validado** porque não havia credencial real no ambiente. Cada
item está no formato dos cards do backlog — objetivo, escopo, passos, critérios
de aceite, testes — para ser pego **um por vez**.

> **Como usar:** escolha UM card, leia a seção "Passos", trabalhe em feature
> branch e rode a suíte antes de dizer que terminou (regra do `CLAUDE.md`).
> Os cards `OPS-*` são de operação/configuração (não mudam código); os `VAL-*`
> exigem credencial real e podem gerar correção de uma linha; os `FUP-*` são
> implementação deferida.

> 🔒 **Nenhum segredo entra neste arquivo, no `.env.example` ou em qualquer
> commit.** A referência de *quais* variáveis existem é o
> [.env.example](.env.example); os *valores* vivem no gerenciador de segredos.

## Estado atual (o que já existe)

| Camada | Situação |
|---|---|
| Conexões OAuth + cofre AES-256-GCM + refresh (F2-T1) | Implementado e testado; **keyring de produção não configurado** |
| Framework de ETL + hypertable Timescale (F2-T2) | Implementado; **migration `0006` exige superusuário** |
| Adapter Meta Ads (F2-T3) | Implementado; nomes de métrica validados por MCP, **envelope da resposta não** |
| Adapter Google Ads (F2-T4) | Implementado; **nada validado contra conta real** |
| Adapter Instagram Insights (F2-T5) | Implementado; **nada validado contra conta real** |
| Adapter Google Search Console (F2-T6) | Implementado; **nada validado contra propriedade real** |
| Camada semântica de métricas (F2-T7) | Implementada; **ROAS definido mas indisponível** (nada emite `revenue` — ver `FUP-5`) |
| API de dashboards (F2-T8) | Implementada; cache Redis por painel com **TTL fixo, sem invalidação ativa** quando o ETL grava dado novo |
| UI de dashboards em `/dados` (F2-T9) | Implementada; **nunca renderizou dado real** — todo teste usa Server Action mockada (ver `VAL-5`) |
| MCP interno de métricas (F2-T10) | Implementado e testado ponta a ponta com `apps/api` real (e2e) e falso (pytest) |
| Agente "Explain this metric" (F2-T11) | Implementado; **nunca rodou contra LLM real** — todo teste usa modelo scriptado (ver `VAL-6`), e **não há ponto de entrada na UI** (ver `FUP-7`) |
| Agendadores (refresh de token e ETL) | Implementados, **DESLIGADOS por padrão** |
| UI / proxy BFF para **conexões e ingestão** | **Não existe** — vincular conta a projeto e enfileirar ETL ainda é HTTP direto no `apps/api` (ver `FUP-1`) |

---

## OPS-1 — Configurar segredos e envs de produção

**Objetivo:** sair do estado "defaults de desenvolvimento" para um ambiente onde
nenhuma credencial é inventada pelo boot e nenhuma falha silenciosa acontece.

**Por que existe:** três coisas hoje têm *default inseguro de dev* e só falham no
momento em que alguém tenta usar de verdade — o keyring do cofre, o token do
salto interno e o bearer dos MCP servers de 1ª parte.

**Escopo:** apenas configuração (variáveis + segredos). Nenhuma mudança de código.

**Passos:**

1. **Keyring do cofre de tokens** (🔒 o mais crítico — sem isto os tokens das
   contas de mídia ficam cifrados com chave pública de dev):
   ```bash
   openssl rand -base64 32
   ```
   Configure `DATA_SOURCE_ENC_KEYS={"1":"<a chave>"}` e
   `DATA_SOURCE_ENC_ACTIVE_KEY=1`. A rotação futura é: adicionar `"2"` ao JSON e
   apontar a ativa nela — a versão antiga continua decriptando o que já está
   gravado (`key_version` por linha).
2. **Apps OAuth das plataformas:** `META_APP_ID`/`META_APP_SECRET` e
   `GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET`. Sem eles o `providerClientCredentials`
   falha fechado ao iniciar o fluxo (é o comportamento correto).
3. **Redirect do callback:** `DATA_SOURCE_OAUTH_REDIRECT_URI` precisa bater
   **exatamente** com o cadastrado no console do provedor (Meta e Google recusam
   divergência de um caractere). Se houver frontend, setar `WEB_APP_URL` para o
   callback redirecionar em vez de devolver JSON.
4. **Google Ads:** `GOOGLE_ADS_DEVELOPER_TOKEN` (segredo) e, se as contas
   ficarem sob uma MCC, `GOOGLE_ADS_LOGIN_CUSTOMER_ID` (10 dígitos, sem hífen).
   Ver **VAL-1** para o nível de acesso do token.
5. **Tokens internos:** `INTERNAL_SERVICE_TOKEN` (salto `services/ai` → `apps/api`,
   F1-T6; fail-closed se ausente) e `AI_INTERNAL_MCP_TOKEN` (bearer fixo dos MCP
   servers de 1ª parte; se ausente é gerado no boot, o que **quebra entre
   réplicas**).
6. **Segredos de sessão:** `JWT_ACCESS_SECRET` fora do valor de exemplo.
7. **Bancos:** `APP_DATABASE_URL` aponta para o `app_user` (sujeito a RLS) e
   `MIGRATION_DATABASE_URL` para o owner — ver **OPS-2**.

**Critérios de aceite:**
- `GET /ready` responde 200 no `apps/api` e no `services/ai` (checa Postgres e
  Redis de verdade).
- Nenhum log de boot mencionando keyring de desenvolvimento.
- Um fluxo OAuth completo grava `data_source_connections` + `data_source_credentials`
  e o `SELECT *` da tabela de conexões **não** contém token.

**Testes:** `pnpm test` e `test:e2e` continuam verdes (os testes usam os defaults
de dev de propósito — a mudança é de ambiente, não de código).

**Arquivos:** [.env.example](.env.example) ·
[token-cipher.service.ts](apps/api/src/data-sources/token-cipher.service.ts) ·
[providers.ts](apps/api/src/data-sources/providers.ts)

---

## OPS-2 — Rodar as migrations em produção (a `0006` exige superusuário)

**Objetivo:** aplicar o schema com o event trigger que fecha o bypass de RLS
pelos chunks do TimescaleDB.

**Por que existe:** 🔒 o Postgres **não** ativa RLS nas tabelas-filhas de uma
hypertable, e o Timescale **copia o GRANT** da hypertable para cada chunk novo.
Sem o event trigger da `0006`, o `app_user` lê métricas de **todos os tenants**
com um `SELECT` direto no chunk (`_timescaledb_internal._hyper_N_M_chunk`). Isso
foi verificado na revisão da F2-T2, antes do fix.

**Escopo:** execução das migrations + verificação de que o trigger existe e age.

**Passos:**

1. `MIGRATION_DATABASE_URL` precisa apontar para um papel **superusuário** —
   `CREATE EVENT TRIGGER` não é permitido para papel comum. (O `app_user` da
   aplicação continua sem privilégio nenhum a mais.)
2. `pnpm --filter @crm-ia/api db:migrate`
3. Confirme o trigger:
   ```sql
   SELECT evtname, evtenabled FROM pg_event_trigger WHERE evtname = 'crm_ia_revoke_chunk_access';
   ```
4. Confirme que ele **agiu** (ingerir uma janela cria chunk novo; o `app_user`
   não pode ter ACL nele):
   ```sql
   SELECT c.relname, c.relacl FROM pg_class c
   JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = '_timescaledb_internal' AND c.relname LIKE '_hyper_%';
   ```
   Nenhuma linha pode listar `app_user`. Leitura/escrita **pela hypertable**
   continua funcionando (o Postgres não checa ACL de filha na expansão por
   herança).

**Critérios de aceite:** o trigger existe, os chunks não têm ACL do `app_user`, e
os e2e de isolamento passam contra o banco de produção-espelho.

**Testes:** [etl.isolation.e2e-spec.ts](apps/api/test/etl.isolation.e2e-spec.ts) —
cobre a regressão do bypass por chunk — e
[metrics-semantic.isolation.e2e-spec.ts](apps/api/test/metrics-semantic.isolation.e2e-spec.ts),
que cobre a `0007` (`project_metric_sources`, sem exigência de superusuário) e o
resultado das consultas agregadas. Rode os dois apontados para o ambiente novo
antes de liberar tráfego. [dashboards.e2e-spec.ts](apps/api/test/dashboards.e2e-spec.ts)
(F2-T8) cobre um isolamento **diferente dos três**: o cache Redis por painel —
prova que dois tenants com parâmetros idênticos nunca leem o número um do outro
mesmo com o cache do outro já quente (não depende de RLS/superusuário, mas vale
rodar contra o Redis de produção-espelho pela mesma razão).

**Arquivos:** [0006_etl_metrics_timescale.sql](apps/api/drizzle/0006_etl_metrics_timescale.sql) ·
[CLAUDE.md](CLAUDE.md) (seção F2-T2)

---

## OPS-3 — Ligar os agendadores e matricular as fontes

**Objetivo:** sair da ingestão manual (`POST /etl/jobs`) para o pull periódico.

**Por que existe:** os dois sweepers vêm **desligados por padrão** (`0`), de
propósito: em dev e CI eles só criariam ruído. Em produção, sem ligar, o token
expira sem renovar e nenhuma métrica entra sozinha.

**Escopo:** configuração + matrícula das fontes. A matrícula ainda **não tem
endpoint HTTP** (ver **FUP-2**), então hoje é chamada programática.

**Passos:**

1. `DATA_SOURCE_REFRESH_INTERVAL_SECONDS=300` — sweeper de refresh de token
   (single-flight por lock Redis, execução estritamente por-tenant).
2. `ETL_SCHEDULER_INTERVAL_SECONDS=300` — sweeper de ingestão.
3. Matricular cada conta a ser puxada:
   ```ts
   await scheduler.enroll(tenantId, source, accountId, {
     granularity: 'day',
     intervalSeconds: 6 * 3600,
     lookbackPeriods: 3, // re-puxa 3 dias: plataformas revisam métrica recente
   });
   ```
   `lookbackPeriods > 1` é intencional e barato — a ingestão é idempotente.
4. Confirme o agendamento no Redis: `ZRANGE etl:schedule 0 -1 WITHSCORES` e
   `ZRANGE ds:refresh:schedule 0 -1 WITHSCORES`.

**Critérios de aceite:** depois de um intervalo, `GET /etl/jobs` mostra jobs
`succeeded` sem ninguém ter chamado o endpoint manual; `data_source_connections.refresh_at`
avança sozinho.

**Testes:** `runDue(now)` é chamável direto — ver
[etl-scheduler.service.spec.ts](apps/api/src/etl/etl-scheduler.service.spec.ts) e
[refresh-scheduler.service.spec.ts](apps/api/src/data-sources/refresh-scheduler.service.spec.ts).

⚠️ **Trade-off conhecido:** perder o Redis órfã os agendamentos (o índice
cross-tenant é o ZSET, não o Postgres). Reconciliação é **FUP-4**.

**Arquivos:** [etl-scheduler.service.ts](apps/api/src/etl/etl-scheduler.service.ts) ·
[refresh-scheduler.service.ts](apps/api/src/data-sources/refresh-scheduler.service.ts)

---

## VAL-1 — Validar o adapter Google Ads contra conta real 🔴

**Objetivo:** confirmar contra uma conta de verdade tudo que hoje é suposição
baseada em documentação pública.

**Por que existe:** não havia MCP nem credencial de Google Ads no ambiente onde a
F2-T4 foi escrita. Diferente do Meta (onde os nomes de métrica foram conferidos
por MCP), **nenhum campo do Google foi visto numa resposta real** — só num
servidor falso que segue a documentação. Este é o card de maior risco/retorno da
lista: cada item abaixo é uma correção de uma linha se estiver errado.

**Escopo:** uma ingestão real de janela curta + comparação com a UI do Google Ads.
Sem mudança de arquitetura; correções pontuais no normalizer/adapter se necessário.

**Passos:**

1. **Cheque o nível de acesso do developer token** no Google Ads API Center:
   - *Test account access*: só consulta contas de teste — serve para validar o
     formato da resposta, **não** os números.
   - *Basic*: 15.000 operações/dia ⇒ mantenha `GOOGLE_ADS_DAILY_OPERATIONS_BUDGET=15000`.
   - *Standard*: praticamente ilimitado ⇒ **ponha `0`**, senão o contador barra
     ingestão que a API aceitaria.
2. **Confirme a versão da API.** `GOOGLE_ADS_BASE_URL` está em `v21`; o Google
   descontinua versão ~1×/ano. Se a resposta vier `NOT_FOUND`/`INVALID_ARGUMENT`
   de versão, é só trocar a env — nenhum código conhece a versão.
3. **Conecte a conta** (fluxo da F2-T1, com token de `manager`):
   ```
   POST /data-sources/connections/google_ads/authorize   → devolve a URL de consentimento
   (abrir no navegador, consentir)
   GET  /data-sources/oauth/callback?...                 → grava conexão + cofre
   GET  /data-sources/connections                        → confere status=active
   ```
   Se a conta estiver sob uma MCC e vier `USER_PERMISSION_DENIED`, falta
   `GOOGLE_ADS_LOGIN_CUSTOMER_ID`.
4. **Ingira uma janela curta** (1–2 dias, conta pequena):
   ```
   POST /etl/jobs
   { "source": "google_ads", "accountId": "123-456-7890",
     "windowStart": "<D-2>T00:00:00Z", "windowEnd": "<D-1>T00:00:00Z",
     "granularity": "day" }
   ```
5. **🔴 Confira a tabela de unidades — é o item nº 1 deste card.** Compare com o
   relatório da UI para o mesmo dia:
   ```sql
   SELECT metric, value, dimensions
   FROM metric_points
   WHERE tenant_id = '<uuid>' AND source = 'google_ads'
     AND dimensions->>'level' = 'account'
   ORDER BY metric;
   ```
   | Sintoma | Causa provável | Correção |
   |---|---|---|
   | `spend`/`cpc`/`cpm` 1.000.000× maior ou menor | campo não estava em micros | `transform` em `SCALAR_METRICS` |
   | `ctr` 100× maior ou menor | a API devolveu percentual, não fração | trocar `toPercent` por `asIs` |
   | `cost_per_action{all}` fora de escala | `costPerConversion` não é micros | idem |
   Tudo isso vive **numa tabela só**, de propósito:
   [google-ads.normalizer.ts](apps/api/src/etl/adapters/google-ads/google-ads.normalizer.ts).
6. **Confira a consulta segmentada de conversões.** Se a API recusar
   `segments.conversion_action_category` junto com `metrics.conversions`, o log
   trará `EtlHttpError` 400. Plano B, nesta ordem: (a) trocar o segmento por
   `segments.conversion_action` (resource name — id estável, mas exige mapear
   id → rótulo depois); (b) desligar com `GOOGLE_ADS_CONVERSION_BREAKDOWN=false`
   e ficar só com o agregado `all` até resolver.
   Arquivo: [gaql.ts](apps/api/src/etl/adapters/google-ads/gaql.ts).
7. **Confirme o formato do `retryDelay`** quando tomar um 429 real (ou force
   com uma rajada). O parser aceita `"30s"` e número puro e busca a chave
   **em qualquer profundidade**; se o Google mandar outro formato, o log dirá
   `nova tentativa ... em <backoff exponencial>` em vez do tempo declarado.
   Arquivo: `parseGoogleAdsRetryDelaySeconds` em
   [google-ads.adapter.ts](apps/api/src/etl/adapters/google-ads/google-ads.adapter.ts).
8. **Confirme o formato do customer id.** Hoje exigimos exatamente 10 dígitos
   (`normalizeCustomerId`). Se aparecer conta legítima com outro tamanho, a
   ingestão vira 400 no enfileiramento — relaxe o regex mantendo `^\d+$`
   (a validação existe porque o id entra no **path** da URL).

**Divergências ESPERADAS — não são bug:**
- **Fuso:** `segments.date` é o dia local da conta, gravado como meia-noite UTC.
  Conta fora de UTC tem deslocamento **constante**, não erro de agregação.
- **Janela de atribuição:** conversões do Google mudam por dias após o fato — por
  isso o scheduler re-puxa `lookbackPeriods`. Comparar D-1 com a UI pode divergir
  e convergir depois.
- **`actions{all}` ≠ soma de `actions{categoria}`** só se você somar errado:
  `all` **contém** as categorias. Nunca some `actions` entre `action_type`.

**Critérios de aceite:**
- `spend`, `impressions`, `clicks`, `ctr`, `cpc` do nível `account` batem com a UI
  do Google Ads para o mesmo dia (tolerância de arredondamento).
- Conversões aparecem em `actions{all}` e, com o breakdown ligado, também por
  categoria.
- Nenhum `EtlHttpError` de 400 nos logs da janela.
- `CLAUDE.md` atualizado: trocar a "nota honesta" da F2-T4 pelo que foi
  **confirmado** e o que foi **corrigido**.

**Testes:** se algum valor mudar, ajuste primeiro o fixture de
[google-ads.e2e-spec.ts](apps/api/test/google-ads.e2e-spec.ts) e os asserts de
[google-ads.normalizer.spec.ts](apps/api/src/etl/adapters/google-ads/google-ads.normalizer.spec.ts)
— a correção deve nascer de um teste vermelho.

**Fora de escopo:** qualquer escrita no Google Ads; descoberta automática de
contas; breakdowns novos.

---

## VAL-2 — Validar o adapter Meta Ads contra conta real

**Objetivo:** fechar as duas suposições que sobraram da F2-T3.

**Por que existe:** o MCP validou os **nomes de métrica** e o formato do ad
account id contra a conta real, mas **não** o envelope da resposta do Insights
(`data`/`paging`/`actions`) nem o campo de bloqueio de BUC.

**Escopo:** uma ingestão real de janela curta + observação de um bloqueio real.

**Passos:**

1. Conecte a conta (`POST /data-sources/connections/meta_ads/authorize`) e ingira
   1–2 dias, como no VAL-1.
2. Confira o envelope: paginação por cursor funcionando (log de "janela
   INCOMPLETA" **não** deve aparecer numa conta pequena) e `actions` chegando
   como lista de `{action_type, value}`.
3. Confira a allowlist `META_ADS_CONVERSION_ACTIONS` contra os `action_type` que
   a conta realmente produz — o default cobre os comuns, mas cada pixel nomeia os
   seus. Um tipo fora da lista simplesmente não vira ponto (silencioso por design).
4. **⚠️ A unidade de `estimated_time_to_regain_access`.** Tratamos como
   **minutos** (documentação do Meta). Só aparece quando o Meta bloqueia de fato,
   então não dá para forçar: quando acontecer, o log dirá
   `BLOQUEADO pelo provedor — pausando Xs (BUC informou Ys)`. Compare com o tempo
   real até destravar. Se for segundos, é uma linha em
   [usage-headers.ts](apps/api/src/etl/usage-headers.ts) (`* 60`). O teto de
   `ETL_RATE_LIMIT_MAX_PAUSE_SECONDS` limita o estrago enquanto isso.

**Critérios de aceite:** números do nível `account` batendo com o Gerenciador de
Anúncios; `CLAUDE.md` atualizado com o que foi confirmado.

**Arquivos:** [meta-ads.adapter.ts](apps/api/src/etl/adapters/meta-ads/meta-ads.adapter.ts) ·
[meta-insights.normalizer.ts](apps/api/src/etl/adapters/meta-ads/meta-insights.normalizer.ts)

---

## VAL-3 — Validar o adapter Instagram Insights contra conta real 🔴

**Objetivo:** confirmar as três suposições que a F2-T5 assumiu sem conseguir ver
uma resposta de verdade.

**Por que existe:** o MCP do Meta disponível é de *ads* (`ads_get_ig_accounts`
listaria mídia promovível, não Insights orgânico) e **nem está liberado** para
esta ad account. Então o adapter foi escrito conforme documentação pública e
coberto por servidor falso — o que valida a lógica, não o contrato.

**Escopo:** conectar um perfil, ingerir uma janela curta e comparar com o app do
Instagram / Meta Business Suite. Correções esperadas são pontuais.

**Passos:**

1. **Conecte o perfil** (a conta IG precisa ser Business/Creator e estar ligada a
   uma Página do Facebook):
   ```
   POST /data-sources/connections/instagram_insights/authorize
   (consentir no navegador)
   GET  /data-sources/connections   → status=active
   ```
   O `accountId` do job é o **ig-user-id** (numérico), não o @usuário.
2. **🔴 Item nº 1 — o dia da série.** Ingira 2–3 dias e compare o `reach` diário
   com o do app:
   ```sql
   SELECT to_char(ts,'YYYY-MM-DD') AS dia, metric, value FROM metric_points
   WHERE tenant_id = '<uuid>' AND source = 'instagram_insights'
     AND dimensions->>'level' = 'account' ORDER BY ts, metric;
   ```
   Se **toda a série estiver deslocada em um dia**, é o `end_time`: ele marca o
   FIM da janela de 24h. A regra atual lê o relógio de parede da string e volta
   24h — acerta as duas formas comuns, mas **quebra se o Graph normalizar para
   `+0000` uma conta em fuso positivo**. Correção isolada em `dayFromEndTime`
   ([instagram-insights.normalizer.ts](apps/api/src/etl/adapters/instagram/instagram-insights.normalizer.ts)).
3. **Confira quais métricas a sua versão da API aceita.** O Meta está migrando
   `impressions` → `views` no IG e mexe em `accounts_engaged`/`total_interactions`
   com frequência. Uma métrica inválida faz o Graph recusar a **chamada inteira**
   (o grupo todo falha, não só ela) — o log mostra `EtlHttpError 400`. A correção
   é env: `INSTAGRAM_SERIES_METRICS` / `INSTAGRAM_PERIOD_METRICS` /
   `INSTAGRAM_MEDIA_METRICS`. Deixar um grupo **vazio** o desliga.
4. **Confirme o field expansion.** `insights.metric(...)` dentro de `/media` é o
   que evita 1 chamada por post. Se a sua versão recusar, o `insights` volta
   vazio e nenhum ponto de post aparece — aí o plano B é uma chamada por post
   (com `INSTAGRAM_MEDIA_PAGE_LIMIT` bem baixo) ou desligar o nível `media`.
5. **Meça o consumo real do limite.** O teto do IG é `4800 × impressões / 24h` e
   **escala com a audiência**: perfil novo tem orçamento quase zero. Rode uma
   janela e confira no log se apareceu pausa por Business Use Case. Se aparecer
   em conta pequena, suba `INSTAGRAM_CACHE_TTL_SECONDS` e/ou desligue o grupo de
   período (que é 1 chamada por dia).
6. **Confirme os dois renomes** olhando o app: `followers` (total) e
   `followers_gained` (novos no dia) têm que bater com "seguidores" e com o
   ganho diário do painel.

**Divergências ESPERADAS — não são bug:**
- **Post congelado:** métrica de post é *lifetime* e só é reingerida enquanto o
  post estiver na janela de lookback. Post antigo para de atualizar por design.
- **`ts` do post é a publicação**, não o dia da coleta — a linha "se move" no
  tempo apenas quando o post é novo.

**Critérios de aceite:** `reach`, `impressions` e `followers` batendo com o app
para o mesmo dia; nenhum `EtlHttpError 400` de métrica inválida; `CLAUDE.md`
atualizado trocando a nota honesta pelo que foi confirmado.

**Testes:** ajuste primeiro os fixtures de
[instagram-insights.e2e-spec.ts](apps/api/test/instagram-insights.e2e-spec.ts) e
do spec do normalizer — a correção deve nascer de um teste vermelho.

---

## VAL-4 — Validar o adapter Google Search Console contra propriedade real

**Objetivo:** confirmar o formato da resposta e, principalmente, **calibrar a
defasagem** com o comportamento real da propriedade.

**Por que existe:** não havia credencial de Search Console no ambiente da F2-T6.
A lógica está coberta por servidor falso (inclusive o cenário de duas rodadas que
preenche o buraco), mas o *tamanho* da defasagem e o formato exato da resposta só
a API real informa.

**Escopo:** conectar uma propriedade, ingerir e comparar com a UI do GSC.

**Passos:**

1. **Conecte a propriedade** (`POST /data-sources/connections/gsc/authorize`).
   O `accountId` do job é a propriedade **na forma exata do GSC**:
   `sc-domain:exemplo.com` ou `https://exemplo.com/`. Se vier 403, o usuário
   OAuth não tem acesso àquela propriedade no Search Console.
2. **🔴 Calibre `GSC_LOOKBACK_DAYS`.** Ingira uma janela dos últimos dias e veja
   até que data vieram linhas:
   ```sql
   SELECT DISTINCT to_char(ts,'YYYY-MM-DD') AS dia FROM metric_points
   WHERE tenant_id = '<uuid>' AND source = 'gsc' ORDER BY 1 DESC LIMIT 10;
   ```
   A diferença entre hoje e o dia mais recente **é a defasagem real** daquela
   propriedade. O default (5) precisa ser **maior** que ela, senão sobra buraco.
   O log do adapter já aponta os dias faltantes ("provável defasagem do GSC").
3. **Confira as métricas** contra o relatório de Desempenho do GSC para o mesmo
   dia: `clicks` e `impressions` diretos, `ctr` em **percentual** (a API manda
   fração; multiplicamos por 100) e `position` na escala do GSC (menor = melhor).
4. **Confira a cardinalidade.** Veja quantas linhas de `query` vieram por dia:
   ```sql
   SELECT to_char(ts,'YYYY-MM-DD') AS dia, count(DISTINCT dimensions->>'query')
   FROM metric_points WHERE tenant_id = '<uuid>' AND dimensions->>'level'='query'
   GROUP BY 1 ORDER BY 1;
   ```
   Se bater no teto (`GSC_MAX_ROWS`, default 5000), o log avisa que a cauda ficou
   de fora — decida se sobe o teto ou aceita só o topo.
5. **Avalie `dataState`.** Com `final` (default) o dia mais recente demora; com
   `all` ele aparece parcial e é corrigido nas rodadas seguintes. É decisão de
   produto, não técnica.
6. **Veja se a cota incomoda.** O contador vem **desligado** (`0`) porque a cota
   do GSC é alta. Se aparecer 429 no log com vários sites no mesmo projeto do
   Google Cloud, ligue `GSC_DAILY_OPERATIONS_BUDGET`.

**Divergências ESPERADAS — não são bug:**
- **Fuso:** as datas do GSC são do Pacífico, gravadas como meia-noite UTC —
  deslocamento constante, não erro de agregação.
- **Soma de `query` ≠ total do site:** o GSC omite termos raros/anonimizados, e
  o total do nível `site` inclui o que não aparece na lista de queries. Isso é do
  GSC, não da ingestão.

**Critérios de aceite:** `clicks`/`impressions`/`ctr`/`position` batendo com a UI;
`GSC_LOOKBACK_DAYS` calibrado acima da defasagem observada; `CLAUDE.md`
atualizado com o que foi confirmado.

**Arquivos:** [gsc.adapter.ts](apps/api/src/etl/adapters/gsc/gsc.adapter.ts) ·
[gsc.normalizer.ts](apps/api/src/etl/adapters/gsc/gsc.normalizer.ts)

---

## VAL-5 — Ver a UI de dashboards com dado real

**Objetivo:** conferir a tela `/dados` (F2-T9) com número que veio de plataforma,
não de mock.

**Por que existe:** a UI é testada com `render` + `axe` e as **Server Actions
mockadas** — o que prova a composição do lote, os estados e a acessibilidade, mas
não que o número renderizado é o certo. Depende do `OPS-3` (agendadores ligados e
fontes matriculadas) e do vínculo em `project_metric_sources`.

**Passos:**
1. Vincule pelo menos uma conta ao projeto:
   `PUT /projects/:id/metric-sources` com `{sources:[{source,accountId}]}`.
   Sem vínculo a tela mostra o vazio **de propósito** (fail-closed da F2-T7) —
   esse é o primeiro caminho a conferir, e não é erro.
2. Abra `/dados`, escolha o projeto e compare os KPIs com o `POST /metrics/value`
   equivalente (o painel manda exatamente os mesmos parâmetros, mais o `source` e
   o `level` que a tela fixa).
3. Confira os três vazios distintos: projeto sem vínculo · canal sem conta
   naquele projeto · sem dado no período. Nenhum pode aparecer como `0`.
4. Ligue e desligue "Comparar com o período anterior" e confirme no log do
   `apps/api` que o lote muda de 36 para 22 idas ao banco (`compare` → `value`).
5. Repita o mesmo filtro em seguida: com o cache da F2-T8 quente, a segunda
   chamada não deve tocar o Postgres.

**Divergências ESPERADAS — não são bug:**
- **Investimento sem símbolo de moeda** (`1.234,56`, não `R$ 1.234,56`): não
  gravamos a moeda da conta — ver `FUP-6`.
- **Dia deslocado** em relação à UI do provedor: a data local da conta é gravada
  como meia-noite UTC (F2-T3/T5/T6).

**Critérios de aceite:** KPI da tela == `POST /metrics/value` com os mesmos
parâmetros, nos quatro canais que tiverem conta vinculada; os três vazios
distinguíveis; nenhum erro no console do browser.

**Arquivos:** [dashboard-panels.ts](apps/web/src/lib/dashboard-panels.ts) ·
[dashboard-workspace.tsx](apps/web/src/components/dados/dashboard-workspace.tsx)

---

## VAL-6 — Rodar o agente "Explain this metric" com LLM real

**Objetivo:** ver se a explicação que sai é **útil** — não só estruturalmente
válida.

**Por que existe:** a F2-T11 é testada com o modelo scriptado (`FakeAdapter`).
Isso prova a mecânica inteira (investiga com mais de uma tool pelo caminho real,
os números vêm das ferramentas, o cost cap corta, o cache não recomputa, o 400 do
`apps/api` volta com a razão), mas o **roteiro é nosso**: nenhum modelo de
verdade decidiu qual ferramenta chamar. O que só aparece com LLM real é se o
prompt de fato leva o modelo a investigar em vez de responder de primeira, e
quantas iterações uma explicação decente custa.

**Passos:**
1. Configure uma chave de provedor (`OPENAI_API_KEY` ou `OPENROUTER_API_KEY`) e,
   se quiser ver o trace, as `LANGFUSE_*`. Depende do `OPS-3` (dado real na
   série) e de um vínculo em `project_metric_sources`.
2. Pegue uma variação real na tela `/dados` e mande o mesmo recorte:
   ```bash
   curl -X POST localhost:8000/v1/agents/explain_metric/run \
     -H 'X-Tenant-Id: <uuid>' -H 'content-type: application/json' \
     -d '{"input":{"metric":"cpa","period_from":"2026-06-01","period_to":"2026-07-01",
          "project_id":"<uuid>","source":"meta_ads",
          "filters":{"level":"account","action_type":"lead"},
          "current_value":32.0,"previous_value":20.0}}'
   ```
3. Confira no Langfuse: quantas iterações, quais ferramentas, custo do run.
   Compare com o `cost_cap_usd` — se ele estourar sempre, o teto está errado
   (ou o prompt está fazendo o modelo passear).
4. **Confira cada número do `summary`** contra `POST /metrics/compare` e
   `POST /metrics/breakdown` com os mesmos parâmetros. Número que não aparece em
   nenhuma resposta de ferramenta é alucinação — e aí o problema é o prompt.
5. Repita a mesma pergunta: a segunda deve voltar `"cached": true` sem custo.

**O que ajustar conforme o resultado:** `AI_EXPLAIN_METRIC_MODEL` (o `balanced`
pode não dar conta da investigação), `AI_EXPLAIN_METRIC_COST_CAP_USD` e o
`max_iterations` do agente. Nenhum deles exige mudar código.

**Critérios de aceite:** a explicação cita só números que apareceram em
resultado de ferramenta; os `warnings` da F2-T7 aparecem em `caveats`; o run cabe
no cost cap; a repetição vem do cache.

**Arquivos:** [explain_metric.py](services/ai/src/ai/agents/builtin/explain_metric.py)
(prompt e limites) · [.env.example](.env.example)

---

## FUP-1 — Proxy BFF + UI de integrações

**Objetivo:** tirar as conexões e a ingestão do "curl com token de manager".

**Escopo:** proxies read-only no `apps/api` para o que hoje só existe no
`services/ai` (credenciais de Meta/Runrun.it, servers MCP) + tela em
`apps/web/(app)/integrations` listando conexões, status, `last_error` e botão de
conectar/reconectar. Ingestão manual e matrícula de agendamento entram na mesma
tela.

**Por que existe:** deferido desde a F1-T5 e repetido em F1-T6, F2-T1, T3 e T4.
É o que falta para um usuário não-técnico usar o módulo. A F2-T9 fechou o lado da
**leitura** (`/dados` mostra os números), mas a tela manda o usuário "vincular em
Fontes de dados" e essa tela ainda não existe — vincular conta a projeto
(`PUT /projects/:id/metric-sources`) e conectar OAuth continuam por HTTP direto.

**Restrições:** o browser **nunca** fala com o `apps/api` (regra da F0-T8) —
Server Actions + Route Handler, cookie httpOnly. O `tenantId` sai sempre do
`TenantContextService`, nunca de query/body.

**Critérios de aceite:** conectar uma conta ponta a ponta pelo navegador, sem
token no cliente; teste de isolamento provando que a listagem é escopada.

---

## FUP-2 — Auto-enroll das conexões + descoberta de contas

**Objetivo:** conectar uma conta e ela passar a ser ingerida sozinha.

**Escopo:** (a) endpoint/serviço de matrícula (hoje `enroll` só é chamável em
código); (b) descoberta das contas de mídia do provedor — `/me/adaccounts` no
Meta, `listAccessibleCustomers`/`customer_client` no Google; (c) mapear **ad
account → conexão** (hoje, com >1 conexão ativa do mesmo provider, o adapter usa
a de `lastRefreshedAt` mais recente e loga um aviso).

**Por que existe:** sem isso, cada conta nova exige intervenção manual, e um
tenant com duas conexões do mesmo provider tem comportamento "a mais recente
ganha", que é razoável mas não é escolha do usuário.

**Arquivos:** `loadActiveByProvider` em
[data-source-connections.service.ts](apps/api/src/data-sources/data-source-connections.service.ts)

---

## FUP-3 — Catálogo de nomes de entidade

**Objetivo:** mostrar "Black Friday 2026" no dashboard em vez de `23851234567890123`.

**Por que existe:** 🔒 nome **não** vira dimensão de propósito — `dimensions` entra
no hash de idempotência, e renomear uma campanha forkaria a série em duas,
órfãando o histórico. A solução é uma tabela lateral `id → nome` (com validade),
resolvida na leitura.

**Escopo:** tabela `entity_catalog` (tenant_id + RLS, padrão de `projects`),
preenchida por uma consulta barata por janela (`campaign.name` no Google,
`campaign_name` no Meta) e um `JOIN` na API de dashboards.

**Critérios de aceite:** renomear uma campanha na plataforma **não** cria série
nova; o dashboard mostra o nome atual e o histórico continua inteiro.

---

## FUP-4 — Robustez de cota, agendamento e alerta

**Objetivo:** fechar os trade-offs assumidos e documentados nos cards.

**Escopo (itens independentes, podem virar cards separados):**

1. **`rateScope: DEVELOPER` do Google.** Quando o erro de cota diz que o bloqueio
   é do developer token (não da conta), pausar só aquele tenant não adianta —
   todos vão bater na mesma parede. Opção: queimar o orçamento diário global.
2. **Fatiar o orçamento diário por tenant.** Hoje `etl:ops:{source}:{dia}` é uma
   chave **global** (a cota é do developer token, que é um só) — um tenant pode
   consumir o dia dos outros.
3. **Reconciliação dos ZSETs.** Perder o Redis órfã agendamentos de refresh e de
   ETL. Um job periódico que re-semeia o ZSET a partir do Postgres resolve.
4. **Entrega real do alerta de conexão quebrada.** Hoje falha de refresh grava
   `status=error` + `last_error` e publica `datasource.connection.broken` no bus —
   mas **ninguém consome** o evento. Falta o consumidor que notifica.
5. **Marcar conexão quebrada a partir do ETL.** Token revogado (code 190 no Meta,
   `AuthenticationError` no Google) hoje só falha o job; o keepalive diário da
   F2-T1 é que detecta. Antecipar isso encurta o tempo de reação.

**Arquivos:** [operation-budget.service.ts](apps/api/src/etl/operation-budget.service.ts) ·
[data-source-refresh.service.ts](apps/api/src/data-sources/data-source-refresh.service.ts)

---

## FUP-5 — Ingerir receita e ligar o ROAS 🔴

**Objetivo:** fazer o ROAS sair do catálogo e virar número.

**Por que existe:** a camada semântica (F2-T7) **já define** `roas = revenue /
spend`, mas nenhum adapter ingere valor de conversão — a F2-T3 e a F2-T4 pararam
em `actions`/`cost_per_action`. Como a disponibilidade é derivada da interseção
das fontes dos componentes, `revenue` sem fonte deixa o ROAS marcado
`available: false` e a consulta devolve `null` + aviso. **Nada precisa mudar no
registro:** basta um adapter emitir a medida `revenue`.

**Escopo:**

1. **Meta Ads** ([meta-insights.normalizer.ts](apps/api/src/etl/adapters/meta-ads/meta-insights.normalizer.ts)):
   pedir `action_values` no `fields` e normalizar para `revenue` com dimensão
   `action_type`, exatamente como `actions` já faz (mesma allowlist
   `META_ADS_CONVERSION_ACTIONS`). Valem as regras da F2-T3: valor ausente é
   **omitido, nunca 0**; só IDs viram dimensão.
2. **Google Ads** ([google-ads.normalizer.ts](apps/api/src/etl/adapters/google-ads/google-ads.normalizer.ts)):
   `metrics.conversionsValue` → `revenue` com `action_type: 'all'`, seguindo o
   par que já existe (`conversions` → `actions{all}`). ⚠️ Conferir se vem em
   micros — a tabela de unidades da F2-T4 é o primeiro ponto a checar.
3. Nenhuma migration, nenhuma mudança no registro de métricas nem no builder de
   consulta: `revenue` já está declarada com `sources: []`. Trocar por
   `[meta_ads, google_ads]` é a única linha do card em `metrics/`.

**Critérios de aceite:** `GET /metrics/catalog` mostra `roas.available: true`;
`POST /metrics/timeseries` de `roas` com `action_type` fixado devolve número;
o ROAS de uma janela é `soma(revenue)/soma(spend)`, **não** a média dos ROAS
diários (a regra da F2-T7 vale de graça, porque o caminho é o mesmo).

**Testes:** normalização do `action_values`/`conversionsValue`; e2e da F2-T7 com
`revenue` no seed provando ROAS agregado corretamente.

**⚠️ Atenção:** `revenue` NÃO deve ser somada entre `action_type` (mesma
sobreposição de tipos da F2-T3) — a exigência `requiresDimension` já está
declarada e cobre isso.

---

## FUP-6 — Moeda e fuso das séries

**Objetivo:** tirar duas ressalvas honestas do caminho do dashboard.

**Por que existe:** a F2-T7 documenta as duas, mas não pode resolvê-las na
leitura — a informação não foi ingerida.

**Escopo:**

1. **Moeda.** `spend` de contas em moedas diferentes é somado sem conversão. A
   F2-T1 não coleta `currency` da conta. Passos: guardar a moeda na conexão
   (`account_currency` do Meta, `customer.currency_code` do Google), propagá-la
   como dimensão ou coluna, e decidir a política (recusar somar moedas
   diferentes **ou** converter com taxa datada — nunca somar em silêncio).
   É por causa disso que a UI da F2-T9 mostra `1.234,56` **sem símbolo**:
   escrever "R$" inventaria o dado. Resolvido isto, `formatMetricValue`
   (`apps/web/src/lib/metric-format.ts`) passa a formatar com a moeda de verdade.
2. **Fuso.** Os pontos são meia-noite UTC carimbada sobre o **dia local da
   conta** (F2-T3/T5/T6): deslocamento constante, não erro de agregação. Semana
   e mês da camada semântica herdam isso. Resolver exige ler o timezone da conta
   e decidir se a série é normalizada na ingestão ou na leitura.

**Critérios de aceite:** somar contas de moedas diferentes vira erro explícito
ou conversão auditável; o dia de uma conta fora de UTC bate com a UI da
plataforma.

**Arquivos:** [metric-registry.ts](apps/api/src/metrics/registry/metric-registry.ts)
(as notas de `spend`) · [data-sources.ts](apps/api/src/db/schema/data-sources.ts)

---

## FUP-7 — Botão "explicar este número" na UI

**Objetivo:** dar ao usuário o caminho até a explicação. O agente existe
(F2-T11), mas só responde a `curl`.

**Por que existe:** a F2-T11 entregou o agente e parou na fronteira de sempre —
o `apps/api` não tem proxy para `services/ai` além do que a F1-T7 abriu
(`GET /ai/models`, `GET /ai/mcp/servers`), e o browser **nunca** fala com o
`apps/api` direto (F0-T8). Sem esses dois elos, cada KPI da tela `/dados` já sabe
tudo que o agente precisa (métrica, período, `source`, `level`, projeto) e não
tem como perguntar.

**Escopo:**
1. **Proxy no BFF** (`AiBffController`, `Role.USER`): `POST /ai/explain-metric`
   que repassa para `POST /v1/agents/explain_metric/run` com o `X-Tenant-Id`
   **sempre do `TenantContextService`** (nunca do body — o padrão da F1-T7). O
   `projectId` do body precisa ser verificado dentro do tenant, como faz o
   `MetricRequestService`.
2. **Server Action + UI**: botão no `KpiCard` (F2-T9) que manda os parâmetros
   que **aquele painel** usou — não um formulário livre; a composição do painel
   é a fonte da verdade do recorte (`dashboard-panels.ts`).
3. **Estado de espera honesto**: uma explicação leva segundos e pode voltar
   `status="failed"` por guardrail. `failed` **não é erro de sistema** — mostre o
   motivo (`cost_cap`, `timeout`, `tools_unavailable`) em vez de um toast
   genérico de falha.

**Cuidados que já estão pagos e não devem ser refeitos:** o agente já repete os
`warnings` da F2-T7 em `caveats` — a UI precisa **mostrá-los junto do resumo**,
não escondê-los; `factors[].entity` é **ID de campanha**, não nome (`FUP-3`); e
o cache é por (tenant, pergunta), então reabrir o mesmo card não custa de novo.

**Critérios de aceite:** clicar em "explicar" num KPI de `/dados` devolve o
resumo com os fatores e as ressalvas na tela; o tenant vem da sessão; nenhum
token cruza o browser; run que estourou guardrail aparece com o motivo.

**Arquivos:** [explain_metric.py](services/ai/src/ai/agents/builtin/explain_metric.py) ·
[ai-bff.controller.ts](apps/api/src/ai-client/ai-bff.controller.ts) ·
[channel-section.tsx](apps/web/src/components/dados/channel-section.tsx)

---

## Referência rápida — endpoints usados nos cards

| Ação | Método | Rota | Papel |
|---|---|---|---|
| Iniciar OAuth de uma fonte | POST | `/data-sources/connections/:provider/authorize` | manager |
| Callback do provedor | GET | `/data-sources/oauth/callback` | público |
| Listar conexões | GET | `/data-sources/connections` | user |
| Forçar refresh de token | POST | `/data-sources/connections/:id/refresh` | manager |
| Remover conexão | DELETE | `/data-sources/connections/:id` | admin |
| Fontes disponíveis | GET | `/etl/sources` | user |
| Enfileirar ingestão | POST | `/etl/jobs` | manager |
| Ver jobs | GET | `/etl/jobs` | user |
| Ler pontos crus (conferência) | GET | `/etl/metrics` | user |
| Catálogo de métricas ("Explain") | GET | `/metrics/catalog[/:metric]` | user |
| KPI (só o total do período) | POST | `/metrics/value` | user |
| Série temporal | POST | `/metrics/timeseries` | user |
| Breakdown por dimensão | POST | `/metrics/breakdown` | user |
| Comparação entre períodos | POST | `/metrics/compare` | user |
| Fontes de um projeto | GET/PUT/DELETE | `/projects/:id/metric-sources` | user / manager / manager |
| Lote de painéis (dashboard, com cache) | POST | `/dashboards/query` | user |
| Métricas para o server MCP (F2-T10) | GET/POST | `/internal/metrics/{catalog,timeseries,breakdown,compare}` | serviço interno (`X-Internal-Token` + `X-Tenant-Id`) |
| Tools de métricas do agente | POST | `/v1/mcp/servers/metrics/tools/{tool}/call` (services/ai) | serviço interno |
| Explicar uma variação (F2-T11) | POST | `/v1/agents/explain_metric/run` (services/ai, `X-Tenant-Id`) | serviço interno |

Providers válidos: `meta_ads`, `google_ads`, `instagram_insights`, `gsc` — os
quatro já com adapter de ETL (F2-T3 → F2-T6) e uma seção na UI de `/dados`
(F2-T9), sempre com `source` e `level` fixados no painel.

As rotas `/internal/*` **não** são expostas ao browser nem ao usuário: são o
salto server-to-server que os servers MCP de 1ª parte usam (CRM na F1-T6,
métricas na F2-T10), e só têm leitura.
