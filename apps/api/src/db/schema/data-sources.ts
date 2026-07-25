import { sql } from 'drizzle-orm';
import {
  integer,
  pgEnum,
  pgPolicy,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { currentTenantId } from './rls';
import { tenants } from './tenants';
import { users } from './users';

// Fontes de dados que um tenant conecta (F2-T1). Read-only nesta fase — nenhuma
// escrita nas plataformas. Um provider por conta externa por tenant.
export const dataSourceProviderEnum = pgEnum('data_source_provider', [
  'meta_ads',
  'google_ads',
  'instagram_insights',
  'gsc',
]);

// Ciclo de vida da conexao. `pending` = fluxo OAuth iniciado mas ainda sem
// callback; `active` = token valido; `expired`/`error` = precisa reconectar
// (dispara alerta); `revoked` = desconectado pelo tenant.
export const dataSourceStatusEnum = pgEnum('data_source_status', [
  'pending',
  'active',
  'expired',
  'error',
  'revoked',
]);

// Metadados NAO-secretos da conexao. Segue o padrao de `projects`: tenant_id
// NOT NULL + FK + politica RLS FOR ALL com USING e WITH CHECK. Nenhum token
// aqui — um SELECT desta tabela nunca retorna segredo (o cofre e separado).
export const dataSourceConnections = pgTable(
  'data_source_connections',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    provider: dataSourceProviderEnum('provider').notNull(),
    status: dataSourceStatusEnum('status').notNull().default('pending'),
    // Conta/propriedade na plataforma (ad account id, site do GSC, etc.).
    // Nullable ate o callback resolver a identidade da conta.
    externalAccountId: text('external_account_id'),
    externalAccountName: text('external_account_name'),
    // Escopos concedidos (space-joined), como devolvidos pelo provedor.
    scopes: text('scopes'),
    tokenExpiresAt: timestamp('token_expires_at', { withTimezone: true }),
    // Quando o job de refresh deve renovar proativamente (fonte da verdade do
    // "quando"; o ZSET no Redis e um indice derivado deste valor).
    refreshAt: timestamp('refresh_at', { withTimezone: true }),
    lastRefreshedAt: timestamp('last_refreshed_at', { withTimezone: true }),
    // Erro sanitizado da ultima falha (nunca corpo cru do provedor).
    lastError: text('last_error'),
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
    unique('data_source_connections_tenant_provider_account_uq').on(
      t.tenantId,
      t.provider,
      t.externalAccountId,
    ),
    pgPolicy('data_source_connections_tenant_isolation', {
      as: 'permissive',
      for: 'all',
      using: sql`tenant_id = ${currentTenantId}`,
      withCheck: sql`tenant_id = ${currentTenantId}`,
    }),
  ],
).enableRLS();

// O COFRE. Tabela separada de proposito: tokens criptografados em repouso ficam
// isolados dos metadados, entao um SELECT em data_source_connections jamais
// vaza segredo. Access/refresh token guardados como `ivB64.tagB64.ctB64`
// (AES-256-GCM); key_version aponta a chave do keyring usada (rotacao).
export const dataSourceCredentials = pgTable(
  'data_source_credentials',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    connectionId: uuid('connection_id')
      .notNull()
      .references(() => dataSourceConnections.id, { onDelete: 'cascade' }),
    accessTokenEnc: text('access_token_enc').notNull(),
    // Meta nao emite refresh_token (renova por re-exchange do long-lived).
    refreshTokenEnc: text('refresh_token_enc'),
    keyVersion: integer('key_version').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    unique('data_source_credentials_connection_uq').on(t.connectionId),
    pgPolicy('data_source_credentials_tenant_isolation', {
      as: 'permissive',
      for: 'all',
      using: sql`tenant_id = ${currentTenantId}`,
      withCheck: sql`tenant_id = ${currentTenantId}`,
    }),
  ],
).enableRLS();
