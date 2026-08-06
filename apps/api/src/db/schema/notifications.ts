import { sql } from 'drizzle-orm';
import {
  index,
  pgPolicy,
  pgTable,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { currentTenantId } from './rls';
import { tenants } from './tenants';
import { users } from './users';

// Notificação in-app (F3-T6). Segue o padrão de `projects`: tenant_id NOT NULL
// + FK cascade + política RLS FOR ALL (USING e WITH CHECK); GRANT ao app_user
// na migration 0011.
//
// 🔒 Duas camadas de recorte, de propósito: a RLS isola por TENANT (fronteira
// dura) e todo acesso da aplicação filtra também por `user_id` — a notificação
// é do usuário, não do workspace. O mesmo desenho da memória privada da F1-T3
// (`tenant + project + user`), pela mesma razão: RLS não modela "meu".
export const notifications = pgTable(
  'notifications',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    // Origem/tipo, para a UI agrupar depois ('automation.action' hoje).
    kind: text('kind').notNull(),
    title: text('title').notNull(),
    body: text('body').notNull(),
    // Contexto opcional: sem FK para não acoplar o módulo de notificações ao
    // ciclo de vida das automações — apagar uma automação não pode apagar o
    // histórico de que o usuário foi avisado.
    automationId: uuid('automation_id'),
    actionId: uuid('action_id'),
    readAt: timestamp('read_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    index('notifications_user_idx').on(t.tenantId, t.userId, t.readAt),
    pgPolicy('notifications_tenant_isolation', {
      as: 'permissive',
      for: 'all',
      using: sql`tenant_id = ${currentTenantId}`,
      withCheck: sql`tenant_id = ${currentTenantId}`,
    }),
  ],
).enableRLS();
