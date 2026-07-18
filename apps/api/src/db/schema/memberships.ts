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
// fluxo privilegiado; app_user so le, exceto o INSERT de self-service do
// signup (abaixo), travado no papel 'user' (o mais baixo da hierarquia).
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
    // Defesa em profundidade: sem o "AND role_id = ...user", RLS so
    // impediria membership cross-tenant — nao impediria um bug/abuso do
    // service inserindo a propria conta como admin no signup. Promocao a
    // operator/manager/admin fica reservada a um fluxo de convite futuro.
    pgPolicy('memberships_insert_self_service', {
      as: 'permissive',
      for: 'insert',
      withCheck: sql`tenant_id = ${currentTenantId}
        AND role_id = (SELECT id FROM roles WHERE slug = 'user')`,
    }),
  ],
).enableRLS();
