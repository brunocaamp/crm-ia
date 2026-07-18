import { defineConfig } from 'drizzle-kit';

// URL de OWNER (crm_ia) — so para migrations. O app usa APP_DATABASE_URL.
// Fallback aponta para o docker-compose local (mesmos defaults do .env.example).
const migrationDatabaseUrl =
  process.env.MIGRATION_DATABASE_URL ??
  'postgresql://crm_ia:change-me@localhost:5432/crm_ia';

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/db/schema/index.ts',
  out: './drizzle',
  dbCredentials: { url: migrationDatabaseUrl },
  verbose: true,
  strict: true,
});
