import { sql } from 'drizzle-orm';
import {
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
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { currentTenantId } from './rls';
import { tenants } from './tenants';

// Granularidades suportadas pelo framework de ETL (F2-T2). Coluna `text` (nao
// enum) pelo mesmo motivo de `source`: a lista cresce com adapters novos.
export type MetricGranularity = 'hour' | 'day';

// Serie temporal normalizada de metricas (F2-T2) — HYPERTABLE do TimescaleDB
// particionada por `ts` (o `create_hypertable` mora na migration; drizzle-kit
// nao modela hypertable, mesmo caso do indice HNSW da F1-T3).
//
// SEM coluna `id`/PK sintetica DE PROPOSITO: o Timescale exige que todo indice
// unico inclua a coluna de particionamento, e uma PK sintetica nao ajudaria em
// nada aqui — a identidade de um ponto E a combinacao de negocio abaixo.
//
// `source` e `text` (nao enum): o id vem do registry de adapters, entao um
// adapter novo nao pode exigir migration.
//
// Dimensoes (campanha, adset, query, pais...) vivem em `dimensions` jsonb —
// o nucleo fica agnostico de fonte. `dimensions_hash` (sha256 do JSON
// canonico, ver etl/dimensions.ts) e o que entra na UNIQUE: jsonb nao serve
// como chave de igualdade estavel.
export const metricPoints = pgTable(
  'metric_points',
  {
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    source: text('source').notNull(),
    accountId: text('account_id').notNull(),
    metric: text('metric').notNull(),
    // double precision (nao numeric): agregacao de serie temporal e o caso de
    // uso, e as APIs de midia ja devolvem os valores como float.
    value: doublePrecision('value').notNull(),
    granularity: text('granularity').$type<MetricGranularity>().notNull(),
    // Coluna de PARTICIONAMENTO da hypertable.
    ts: timestamp('ts', { withTimezone: true }).notNull(),
    dimensions: jsonb('dimensions')
      .$type<Record<string, string | number>>()
      .notNull()
      .default({}),
    dimensionsHash: text('dimensions_hash').notNull(),
    ingestedAt: timestamp('ingested_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    // O MECANISMO DE IDEMPOTENCIA: reprocessar a mesma janela cai neste indice
    // e vira UPDATE (ON CONFLICT), nunca linha duplicada. Inclui `ts` porque o
    // Timescale exige a coluna de particionamento em todo indice unico.
    uniqueIndex('metric_points_idem_uq').on(
      t.tenantId,
      t.source,
      t.accountId,
      t.metric,
      t.granularity,
      t.dimensionsHash,
      t.ts,
    ),
    // Leitura tipica de dashboard: uma metrica de uma fonte no tempo.
    index('metric_points_tenant_source_ts_idx').on(
      t.tenantId,
      t.source,
      t.metric,
      t.ts.desc(),
    ),
    pgPolicy('metric_points_tenant_isolation', {
      as: 'permissive',
      for: 'all',
      using: sql`tenant_id = ${currentTenantId}`,
      withCheck: sql`tenant_id = ${currentTenantId}`,
    }),
  ],
).enableRLS();

// Ciclo de vida de um job de ingestao. `pending` = enfileirado (evento no bus);
// `running` = worker pegou; `succeeded`/`failed` = terminal.
export const etlJobStatusEnum = pgEnum('etl_job_status', [
  'pending',
  'running',
  'succeeded',
  'failed',
]);

// Fila/estado dos jobs de ETL por fonte+tenant (F2-T2). Segue o padrao RLS de
// `projects`. O disparo em si e event-driven (evento `etl.job.requested` no
// bus); esta tabela e o estado duravel: historico, tentativas, erro e — via
// UNIQUE da janela — a idempotencia de ENFILEIRAMENTO (reenfileirar a mesma
// janela reusa a linha em vez de criar um job irmao).
export const etlJobs = pgTable(
  'etl_jobs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    source: text('source').notNull(),
    accountId: text('account_id').notNull(),
    windowStart: timestamp('window_start', { withTimezone: true }).notNull(),
    windowEnd: timestamp('window_end', { withTimezone: true }).notNull(),
    granularity: text('granularity').$type<MetricGranularity>().notNull(),
    status: etlJobStatusEnum('status').notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    pointsIngested: integer('points_ingested').notNull().default(0),
    // Erro sanitizado da ultima falha (nunca corpo cru do provedor).
    lastError: text('last_error'),
    scheduledAt: timestamp('scheduled_at', { withTimezone: true }),
    startedAt: timestamp('started_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    unique('etl_jobs_tenant_window_uq').on(
      t.tenantId,
      t.source,
      t.accountId,
      t.granularity,
      t.windowStart,
      t.windowEnd,
    ),
    index('etl_jobs_tenant_status_idx').on(t.tenantId, t.status),
    pgPolicy('etl_jobs_tenant_isolation', {
      as: 'permissive',
      for: 'all',
      using: sql`tenant_id = ${currentTenantId}`,
      withCheck: sql`tenant_id = ${currentTenantId}`,
    }),
  ],
).enableRLS();
