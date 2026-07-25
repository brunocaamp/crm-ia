import { Pool } from 'pg';
import { DataSourceConnectionsService } from '../src/data-sources/data-source-connections.service';
import { TokenCipherService } from '../src/data-sources/token-cipher.service';
import { TenantDbService } from '../src/db/tenant-db.service';

// Isolamento por tenant NA CAMADA DE DADOS (F2-T1). Seed roda como owner
// (bypassa RLS) para montar o cenario; os asserts usam o DataSourceConnections
// Service real (via app_user + withTenant) — o mesmo caminho do worker de
// refresh. Prova que o tenant B nunca le/decripta a conexao/credencial do A.
// Requer o docker compose (Postgres) de pe + migrations aplicadas.

const MIGRATION_DATABASE_URL =
  process.env.MIGRATION_DATABASE_URL ??
  'postgresql://crm_ia:change-me@localhost:5432/crm_ia';

const SECRET_A = 'access-token-do-tenant-A';

jest.setTimeout(30000);

describe('DataSources tenant isolation (data layer)', () => {
  let admin: Pool;
  let tenantDb: TenantDbService;
  let service: DataSourceConnectionsService;
  let cipher: TokenCipherService;

  let tenantA: string;
  let tenantB: string;
  let connectionA: string;

  async function cleanup(): Promise<void> {
    await admin.query(
      `DELETE FROM data_source_connections WHERE tenant_id IN (SELECT id FROM tenants WHERE slug LIKE 'ds-iso-%')`,
    );
    await admin.query(`DELETE FROM tenants WHERE slug LIKE 'ds-iso-%'`);
  }

  beforeAll(async () => {
    admin = new Pool({ connectionString: MIGRATION_DATABASE_URL });
    tenantDb = new TenantDbService();
    cipher = new TokenCipherService(); // keyring de dev (versao 1)
    service = new DataSourceConnectionsService(tenantDb, cipher);
    await cleanup();

    const seeded = await admin.query<{ id: string }>(
      `INSERT INTO tenants (name, slug) VALUES
         ('DS Iso A', 'ds-iso-a'), ('DS Iso B', 'ds-iso-b')
       RETURNING id`,
    );
    [tenantA, tenantB] = [seeded.rows[0].id, seeded.rows[1].id];

    const conn = await admin.query<{ id: string }>(
      `INSERT INTO data_source_connections
         (tenant_id, provider, status, external_account_id, external_account_name)
       VALUES ($1, 'gsc', 'active', 'site-A', 'site-A.example.com')
       RETURNING id`,
      [tenantA],
    );
    connectionA = conn.rows[0].id;

    const enc = cipher.encrypt(SECRET_A);
    await admin.query(
      `INSERT INTO data_source_credentials
         (tenant_id, connection_id, access_token_enc, key_version)
       VALUES ($1, $2, $3, $4)`,
      [tenantA, connectionA, enc.enc, enc.keyVersion],
    );
  });

  afterAll(async () => {
    await cleanup();
    await admin.end();
    await tenantDb.onModuleDestroy();
  });

  it('tenant A ve a propria conexao; tenant B nao', async () => {
    const aRows = await service.list(tenantA);
    expect(aRows.some((r) => r.id === connectionA)).toBe(true);

    const bRows = await service.list(tenantB);
    expect(bRows.some((r) => r.id === connectionA)).toBe(false);
  });

  it('tenant A decripta o proprio token (controle positivo)', async () => {
    const loaded = await service.loadForRefresh(tenantA, connectionA);
    expect(loaded).not.toBeNull();
    expect(loaded!.accessToken).toBe(SECRET_A);
  });

  it('tenant B nao carrega/decripta a credencial do tenant A (RLS => null)', async () => {
    const loaded = await service.loadForRefresh(tenantB, connectionA);
    expect(loaded).toBeNull();
  });

  it('tenant B nao encontra nem deleta a conexao do tenant A', async () => {
    await expect(service.findOne(tenantB, connectionA)).rejects.toThrow(
      /nao encontrada/i,
    );
    await expect(service.remove(tenantB, connectionA)).rejects.toThrow(
      /nao encontrada/i,
    );
    // Continua viva.
    const check = await admin.query(
      `SELECT 1 FROM data_source_connections WHERE id = $1`,
      [connectionA],
    );
    expect(check.rows).toHaveLength(1);
  });
});
