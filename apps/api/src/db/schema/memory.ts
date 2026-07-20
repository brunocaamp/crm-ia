import { sql } from 'drizzle-orm';
import {
  boolean,
  halfvec,
  pgPolicy,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { conversations } from './conversations';
import { projects } from './projects';
import { currentTenantId } from './rls';
import { tenants } from './tenants';
import { users } from './users';

// Dimensao do text-embedding-3-large (F1-T3). Fixa na coluna: mudar o modelo de
// embedding exige nova migration + re-embed. `halfvec` (meia precisao) e a
// forma recomendada do pgvector para >2000 dims — permite indice HNSW (limite
// 4000), enquanto `vector` so indexa ate 2000. Perda de precisao e negligivel
// para ranking de similaridade.
export const EMBEDDING_DIMENSIONS = 3072;

// Memoria de longo prazo, PRIVADA POR USUARIO (F1-T3, decisao do usuario):
// namespace = tenant + project + user. RLS garante o isolamento por TENANT
// (camada dura); project/user sao WHERE de aplicacao no MemoryService.
// user_id ON DELETE CASCADE: apagar o usuario apaga a memoria dele (LGPD).
export const memories = pgTable(
  'memories',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    // Proveniencia; a conversa some mas a memoria fica (set null).
    conversationId: uuid('conversation_id').references(() => conversations.id, {
      onDelete: 'set null',
    }),
    content: text('content').notNull(),
    embedding: halfvec('embedding', {
      dimensions: EMBEDDING_DIMENSIONS,
    }).notNull(),
    // TTL/decay: retrieval so considera memoria nao expirada. Preenchido pelo
    // worker (now()+TTL); nulo = sem expiracao.
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  () => [
    pgPolicy('memories_tenant_isolation', {
      as: 'permissive',
      for: 'all',
      using: sql`tenant_id = ${currentTenantId}`,
      withCheck: sql`tenant_id = ${currentTenantId}`,
    }),
  ],
).enableRLS();

// Consentimento explicito de memoria, por usuario-projeto (opt-in). Sem uma
// linha opted_in=true, o MemoryService nao le nem grava nada para o par
// (usuario, projeto).
export const memoryConsent = pgTable(
  'memory_consent',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    optedIn: boolean('opted_in').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    unique('memory_consent_tenant_project_user_uq').on(
      t.tenantId,
      t.projectId,
      t.userId,
    ),
    pgPolicy('memory_consent_tenant_isolation', {
      as: 'permissive',
      for: 'all',
      using: sql`tenant_id = ${currentTenantId}`,
      withCheck: sql`tenant_id = ${currentTenantId}`,
    }),
  ],
).enableRLS();
