import { sql } from 'drizzle-orm';
import { pgPolicy, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

// Catalogo global de papeis: admin > manager > operator > user (hierarquia
// mora no codigo, em authz/role.ts — aqui e so o catalogo). Populado por seed
// na migration. Leitura livre para qualquer tenant; escrita somente via
// migrations (owner) — sem politica de escrita para app_user.
export const roles = pgTable(
  'roles',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    slug: text('slug').notNull().unique(),
    name: text('name').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  () => [
    pgPolicy('roles_read_all', {
      as: 'permissive',
      for: 'select',
      using: sql`true`,
    }),
  ],
).enableRLS();
