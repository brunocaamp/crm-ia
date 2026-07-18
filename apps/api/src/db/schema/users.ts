import { sql } from 'drizzle-orm';
import { pgPolicy, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { currentTenantId } from './rls';

// Identidade GLOBAL cross-tenant: um user pode pertencer a varios tenants via
// memberships. Visibilidade limitada pelo RLS: o tenant atual so enxerga users
// que tem membership nele. Criacao de user (signup) tem politica de INSERT
// propria (abaixo) — demais escritas (update/delete) seguem default-deny.
export const users = pgTable(
  'users',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    email: text('email').notNull().unique(),
    name: text('name').notNull(),
    passwordHash: text('password_hash').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  () => [
    pgPolicy('users_visible_via_membership', {
      as: 'permissive',
      for: 'select',
      using: sql`EXISTS (
        SELECT 1 FROM memberships m
        WHERE m.user_id = users.id
          AND m.tenant_id = ${currentTenantId}
      )`,
    }),
    // WITH CHECK (true) e intencional: users nao tem tenant_id (identidade
    // global), entao RLS nao tem o que verificar na escrita. A protecao real
    // e a UNIQUE(email) e o fato de um user sem membership ficar invisivel
    // (SELECT acima exige EXISTS membership).
    pgPolicy('users_insert_self_service', {
      as: 'permissive',
      for: 'insert',
      withCheck: sql`true`,
    }),
  ],
).enableRLS();
