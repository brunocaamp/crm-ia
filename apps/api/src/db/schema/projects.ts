import { sql } from 'drizzle-orm';
import {
  pgPolicy,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { folders } from './folders';
import { currentTenantId } from './rls';
import { tenants } from './tenants';

// Primeira tabela de negocio. Padrao para TODA tabela de negocio futura:
// tenant_id NOT NULL + FK + politica FOR ALL com USING e WITH CHECK.
// WITH CHECK impede INSERT/UPDATE gravando tenant_id de outro tenant.
export const projects = pgTable(
  'projects',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    // Pasta que organiza o projeto (F1-T2). Nullable: projeto pode ficar
    // "sem pasta". Deletar a pasta desfilia o projeto (SET NULL), nunca apaga.
    folderId: uuid('folder_id').references(() => folders.id, {
      onDelete: 'set null',
    }),
    name: text('name').notNull(),
    description: text('description'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    unique('projects_tenant_name_uq').on(t.tenantId, t.name),
    pgPolicy('projects_tenant_isolation', {
      as: 'permissive',
      for: 'all',
      using: sql`tenant_id = ${currentTenantId}`,
      withCheck: sql`tenant_id = ${currentTenantId}`,
    }),
  ],
).enableRLS();
