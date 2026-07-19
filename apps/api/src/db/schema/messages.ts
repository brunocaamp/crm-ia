import { sql } from 'drizzle-orm';
import {
  integer,
  pgEnum,
  pgPolicy,
  pgTable,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { conversations } from './conversations';
import { currentTenantId } from './rls';
import { tenants } from './tenants';

// role e SEMPRE atribuido pelo servidor (ConversationsService) — o DTO de
// envio de mensagem nunca aceita `role` do cliente. Isso fecha a porta pra um
// caller forjar uma mensagem `system` (prompt injection via role spoofing).
export const messageRoleEnum = pgEnum('message_role', [
  'system',
  'user',
  'assistant',
]);

// Mensagem de uma conversa (F1-T2). model/provider/tokens/custo so existem
// para mensagens do assistente (a resposta real do AI Gateway) — mensagens do
// usuario ficam com esses campos NULL. Sem updated_at: mensagem e imutavel
// uma vez criada (sem edicao nesta tarefa).
export const messages = pgTable(
  'messages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => conversations.id, { onDelete: 'cascade' }),
    role: messageRoleEnum('role').notNull(),
    content: text('content').notNull(),
    model: text('model'),
    provider: text('provider'),
    promptTokens: integer('prompt_tokens'),
    completionTokens: integer('completion_tokens'),
    costMicroUsd: integer('cost_micro_usd'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  () => [
    pgPolicy('messages_tenant_isolation', {
      as: 'permissive',
      for: 'all',
      using: sql`tenant_id = ${currentTenantId}`,
      withCheck: sql`tenant_id = ${currentTenantId}`,
    }),
  ],
).enableRLS();
