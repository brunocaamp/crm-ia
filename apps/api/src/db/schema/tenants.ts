import { sql } from 'drizzle-orm';
import { pgPolicy, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { currentTenantId } from './rls';

// Tabela raiz do multi-tenant. Nao tem tenant_id: ela E o tenant.
// Escrita (provisionamento de tenant) e operacao administrativa — sem politica
// de escrita para app_user; RLS default-deny bloqueia INSERT/UPDATE/DELETE.
export const tenants = pgTable(
  'tenants',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    slug: text('slug').notNull().unique(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  () => [
    pgPolicy('tenants_isolation_select', {
      as: 'permissive',
      for: 'select',
      using: sql`id = ${currentTenantId}`,
    }),
  ],
).enableRLS();
