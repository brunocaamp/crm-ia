import { sql } from 'drizzle-orm';
import { pgPolicy, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { currentTenantId } from './rls';
import { projects } from './projects';
import { tenants } from './tenants';
import { users } from './users';

// Conversa de chat (F1-T2), sempre dentro de um projeto. `model` guarda o
// default da conversa (tier/provider-model/registry — mesmo vocabulario do
// AI Gateway; a validacao de qual modelo existe fica so no gateway, nao
// duplicamos o catalogo aqui). createdBy e so metadado (RBAC deste modulo
// nao faz checagem de dono — ver CLAUDE.md F1-T2).
export const conversations = pgTable(
  'conversations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    title: text('title').notNull().default('Nova conversa'),
    model: text('model').notNull().default('balanced'),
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
    pgPolicy('conversations_tenant_isolation', {
      as: 'permissive',
      for: 'all',
      using: sql`tenant_id = ${currentTenantId}`,
      withCheck: sql`tenant_id = ${currentTenantId}`,
    }),
  ],
).enableRLS();
