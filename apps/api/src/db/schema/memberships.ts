import { sql } from 'drizzle-orm';
import {
  pgPolicy,
  pgTable,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { currentTenantId } from './rls';
import { roles } from './roles';
import { tenants } from './tenants';
import { users } from './users';

// Vinculo usuario↔tenant↔papel. Convite/remocao de membros mexe em permissao —
// fluxo privilegiado; app_user so le (default-deny para escrita).
export const memberships = pgTable(
  'memberships',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    roleId: uuid('role_id')
      .notNull()
      .references(() => roles.id, { onDelete: 'restrict' }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    unique('memberships_tenant_user_uq').on(t.tenantId, t.userId),
    pgPolicy('memberships_isolation_select', {
      as: 'permissive',
      for: 'select',
      using: sql`tenant_id = ${currentTenantId}`,
    }),
  ],
).enableRLS();
