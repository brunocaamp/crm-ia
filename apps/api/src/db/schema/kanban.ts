import { sql } from 'drizzle-orm';
import {
  index,
  integer,
  pgEnum,
  pgPolicy,
  pgTable,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { currentTenantId } from './rls';
import { projects } from './projects';
import { tenants } from './tenants';
import { users } from './users';

// Kanban de gestao de tarefas da equipe (F3-T1). Tres tabelas seguem o padrao
// de `projects`: tenant_id NOT NULL + FK cascade + politica FOR ALL com USING e
// WITH CHECK. O GRANT ao app_user mora na migration 0008.

// Prioridade do card. Enum (nao text livre) porque a UI/automacoes filtram por
// valor conhecido; default 'medium' para o caso comum.
export const cardPriorityEnum = pgEnum('kanban_card_priority', [
  'low',
  'medium',
  'high',
  'urgent',
]);

// Quadro Kanban. `project_id` e nullable: um board pode existir solto ("tarefas
// da equipe") ou ser organizado sob um projeto. Deletar o projeto desfilia o
// board (SET NULL), nunca apaga suas tarefas — mesma semantica de
// projects.folder_id.
export const boards = pgTable(
  'boards',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    projectId: uuid('project_id').references(() => projects.id, {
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
  () => [
    pgPolicy('boards_tenant_isolation', {
      as: 'permissive',
      for: 'all',
      using: sql`tenant_id = ${currentTenantId}`,
      withCheck: sql`tenant_id = ${currentTenantId}`,
    }),
  ],
).enableRLS();

// Coluna do board (estagio do Kanban). `position` ordena as colunas dentro do
// board — inteiro contiguo, reindexado ao mover (ver ColumnsService). Nome
// `board_columns` (nao `columns`) para nao colidir com o information_schema.
export const boardColumns = pgTable(
  'board_columns',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    boardId: uuid('board_id')
      .notNull()
      .references(() => boards.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    position: integer('position').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    index('board_columns_board_idx').on(t.tenantId, t.boardId),
    pgPolicy('board_columns_tenant_isolation', {
      as: 'permissive',
      for: 'all',
      using: sql`tenant_id = ${currentTenantId}`,
      withCheck: sql`tenant_id = ${currentTenantId}`,
    }),
  ],
).enableRLS();

// Card = tarefa. `board_id` e denormalizado ao lado de `column_id` (o card
// sempre pertence a uma coluna, que pertence a um board) para permitir listar
// o board inteiro numa consulta sem join. `assignee_id`/`created_by` sao
// SET NULL: apagar o usuario nao apaga a tarefa, so a desassocia. `labels` e um
// array de texto (sem catalogo de labels nesta tarefa). `position` ordena os
// cards dentro da coluna — inteiro contiguo, reindexado ao mover.
export const cards = pgTable(
  'cards',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    boardId: uuid('board_id')
      .notNull()
      .references(() => boards.id, { onDelete: 'cascade' }),
    columnId: uuid('column_id')
      .notNull()
      .references(() => boardColumns.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    description: text('description'),
    assigneeId: uuid('assignee_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    dueDate: timestamp('due_date', { withTimezone: true }),
    priority: cardPriorityEnum('priority').notNull().default('medium'),
    labels: text('labels')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    position: integer('position').notNull(),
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
  (t) => [
    // Leitura tipica: os cards de uma coluna em ordem.
    index('cards_column_idx').on(t.tenantId, t.columnId, t.position),
    pgPolicy('cards_tenant_isolation', {
      as: 'permissive',
      for: 'all',
      using: sql`tenant_id = ${currentTenantId}`,
      withCheck: sql`tenant_id = ${currentTenantId}`,
    }),
  ],
).enableRLS();
