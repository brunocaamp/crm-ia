import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  pgPolicy,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { currentTenantId } from './rls';
import { tenants } from './tenants';

// Arvore de pastas (F1-T2): agrupa projetos, pode aninhar (parent_id
// self-referencing). Deletar pasta nao-vazia e bloqueado a nivel de servico
// (FoldersService) — o ON DELETE CASCADE aqui e so a garantia do banco caso
// a checagem de aplicacao seja contornada, nao o fluxo esperado.
export const folders = pgTable(
  'folders',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    parentId: uuid('parent_id').references((): AnyPgColumn => folders.id, {
      onDelete: 'cascade',
    }),
    name: text('name').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    unique('folders_tenant_parent_name_uq').on(t.tenantId, t.parentId, t.name),
    pgPolicy('folders_tenant_isolation', {
      as: 'permissive',
      for: 'all',
      using: sql`tenant_id = ${currentTenantId}`,
      withCheck: sql`tenant_id = ${currentTenantId}`,
    }),
  ],
).enableRLS();
