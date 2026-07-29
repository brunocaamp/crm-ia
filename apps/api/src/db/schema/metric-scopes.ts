import { sql } from 'drizzle-orm';
import {
  index,
  pgPolicy,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { projects } from './projects';
import { currentTenantId } from './rls';
import { tenants } from './tenants';

// Quais series da hypertable pertencem a um projeto (F2-T7).
//
// POR QUE UMA TABELA DE VINCULO, e nao uma coluna `project_id` em
// `metric_points`: um ponto pertence a uma CONTA (ad account, propriedade do
// GSC, conta do IG), nao a um projeto — e a mesma conta pode servir dois
// projetos. Carimbar o projeto na serie obrigaria a reingerir tudo a cada
// remapeamento, e a chave de idempotencia da F2-T2 mudaria de forma.
//
// O par (source, account_id) e EXATAMENTE a chave que `metric_points` usa, entao
// resolver o escopo de um projeto e um `IN` sobre as linhas daqui.
//
// Padrao de `projects`: tenant_id NOT NULL + FK + politica FOR ALL com USING e
// WITH CHECK (o GRANT ao app_user esta na migration).
export const projectMetricSources = pgTable(
  'project_metric_sources',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    // `source` e `account_id` sao `text` pelo mesmo motivo de `metric_points`:
    // o id da fonte vem do registry de adapters, entao uma fonte nova nao pode
    // exigir migration.
    source: text('source').notNull(),
    accountId: text('account_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    unique('project_metric_sources_uq').on(
      t.tenantId,
      t.projectId,
      t.source,
      t.accountId,
    ),
    // Leitura tipica: resolver o escopo de UM projeto antes de consultar.
    index('project_metric_sources_project_idx').on(t.tenantId, t.projectId),
    pgPolicy('project_metric_sources_tenant_isolation', {
      as: 'permissive',
      for: 'all',
      using: sql`tenant_id = ${currentTenantId}`,
      withCheck: sql`tenant_id = ${currentTenantId}`,
    }),
  ],
).enableRLS();
