import { sql } from 'drizzle-orm';
import {
  boolean,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgEnum,
  pgPolicy,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { currentTenantId } from './rls';
import { tenants } from './tenants';
import { users } from './users';

// Motor de automações — schema declarativo + versionamento (F3-T3). Duas tabelas
// seguem o padrão de `projects`: tenant_id NOT NULL + FK cascade + política RLS
// FOR ALL com USING e WITH CHECK. O GRANT ao app_user mora na migration 0009.
// A spec é jsonb VALIDADO na aplicação (automation-spec.ts) — o banco guarda a
// forma final confiável; execução é a F3-T5.

// Status = ciclo de vida da automação, separado do histórico de versões:
// rascunho (recém-criada), ativa (elegível para rodar na F3-T5), pausada
// (desligada temporariamente). Mudar status NÃO cria versão.
export const automationStatusEnum = pgEnum('automation_status', [
  'draft',
  'active',
  'paused',
]);

// A automação corrente: aponta para a versão vigente (`version`) e carrega a
// `spec` vigente inline (a mesma que está na linha de `automation_versions` com
// aquele número) para leitura sem join.
export const automations = pgTable(
  'automations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    status: automationStatusEnum('status').notNull().default('draft'),
    // Número da versão vigente (começa em 1, incrementa a cada edição).
    version: integer('version').notNull().default(1),
    spec: jsonb('spec').notNull(),
    createdBy: uuid('created_by').references(() => users.id, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  () => [
    pgPolicy('automations_tenant_isolation', {
      as: 'permissive',
      for: 'all',
      using: sql`tenant_id = ${currentTenantId}`,
      withCheck: sql`tenant_id = ${currentTenantId}`,
    }),
  ],
).enableRLS();

// Histórico de EDIÇÕES da definição. Cada edição de name/spec grava uma linha
// (snapshot completo), permitindo ver a evolução e (futuro) reverter. UNIQUE
// (automation_id, version) garante numeração densa e sem colisão.
export const automationVersions = pgTable(
  'automation_versions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    automationId: uuid('automation_id')
      .notNull()
      .references(() => automations.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    name: text('name').notNull(),
    spec: jsonb('spec').notNull(),
    // Nota opcional de quem editou ("ajustei o limiar", etc.).
    note: text('note'),
    createdBy: uuid('created_by').references(() => users.id, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    unique('automation_versions_automation_version_uq').on(
      t.automationId,
      t.version,
    ),
    index('automation_versions_automation_idx').on(t.tenantId, t.automationId),
    pgPolicy('automation_versions_tenant_isolation', {
      as: 'permissive',
      for: 'all',
      using: sql`tenant_id = ${currentTenantId}`,
      withCheck: sql`tenant_id = ${currentTenantId}`,
    }),
  ],
).enableRLS();

// --- Execução (F3-T5) ------------------------------------------------------

// O que originou a execução. `manual` = disparo sob demanda de um gestor.
export const automationTriggerKindEnum = pgEnum('automation_trigger_kind', [
  'cron',
  'event',
  'manual',
]);

// `skipped` NÃO é falha: é a automação decidindo não agir (condição não
// satisfeita, kill switch ligado, teto de execuções do tenant). Separar de
// `failed` é o que deixa o ledger legível — um alerta que não disparou porque
// o CPL estava bom não é um erro.
export const automationRunStatusEnum = pgEnum('automation_run_status', [
  'pending',
  'running',
  'succeeded',
  'failed',
  'skipped',
]);

// Ledger DURÁVEL de execuções (F3-T5). É o que faz uma execução sobreviver a
// reinício: o run existe no Postgres antes de qualquer trabalho, o bus
// (Redis Streams) redelivra a mensagem, e o `checkpoint` diz de onde retomar.
//
// 🔒 `spec` é um SNAPSHOT da definição no momento do enfileiramento (junto com
// `automation_version`): editar a automação no meio do voo não muda o que este
// run faz, e não existe caminho de linguagem natural até aqui — o executor lê
// esta coluna, já validada.
export const automationRuns = pgTable(
  'automation_runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    automationId: uuid('automation_id')
      .notNull()
      .references(() => automations.id, { onDelete: 'cascade' }),
    automationVersion: integer('automation_version').notNull(),
    spec: jsonb('spec').notNull(),
    triggerKind: automationTriggerKindEnum('trigger_kind').notNull(),
    // Identidade do disparo: minuta LOCAL do cron, `eventId` do bus ou o
    // instante do disparo manual. Ver a UNIQUE abaixo.
    dedupeKey: text('dedupe_key').notNull(),
    status: automationRunStatusEnum('status').notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    // Estágio concluído + o que já foi apurado. Redelivery retoma daqui em vez
    // de reler a métrica.
    checkpoint: jsonb('checkpoint'),
    observedValue: doublePrecision('observed_value'),
    conditionMet: boolean('condition_met'),
    costUsd: doublePrecision('cost_usd').notNull().default(0),
    skipReason: text('skip_reason'),
    lastError: text('last_error'),
    scheduledAt: timestamp('scheduled_at', { withTimezone: true }).notNull(),
    startedAt: timestamp('started_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    heartbeatAt: timestamp('heartbeat_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    // Idempotência do ENFILEIRAMENTO (mesmo mecanismo da UNIQUE de janela de
    // `etl_jobs`): o mesmo tick de cron ou o mesmo evento reusa a linha em vez
    // de criar um run irmão que notificaria duas vezes.
    unique('automation_runs_dedupe_uq').on(
      t.tenantId,
      t.automationId,
      t.dedupeKey,
    ),
    index('automation_runs_automation_idx').on(t.tenantId, t.automationId),
    pgPolicy('automation_runs_tenant_isolation', {
      as: 'permissive',
      for: 'all',
      using: sql`tenant_id = ${currentTenantId}`,
      withCheck: sql`tenant_id = ${currentTenantId}`,
    }),
  ],
).enableRLS();

// Kill switch POR TENANT — durável de propósito: um switch só em Redis seria
// esquecido num flush/restart e as automações voltariam a rodar sozinhas, que é
// o oposto do que um botão de emergência precisa garantir. O switch GLOBAL da
// plataforma é a env `AUTOMATIONS_KILL_SWITCH` (ver kill-switch.service.ts).
export const automationKillSwitch = pgTable(
  'automation_kill_switch',
  {
    tenantId: uuid('tenant_id')
      .primaryKey()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    stopped: boolean('stopped').notNull().default(false),
    reason: text('reason'),
    updatedBy: uuid('updated_by').references(() => users.id, {
      onDelete: 'set null',
    }),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  () => [
    pgPolicy('automation_kill_switch_tenant_isolation', {
      as: 'permissive',
      for: 'all',
      using: sql`tenant_id = ${currentTenantId}`,
      withCheck: sql`tenant_id = ${currentTenantId}`,
    }),
  ],
).enableRLS();
