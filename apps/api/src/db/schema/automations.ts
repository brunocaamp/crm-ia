import { sql } from 'drizzle-orm';
import {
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
