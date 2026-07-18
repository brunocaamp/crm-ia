import { eq } from 'drizzle-orm';
import { Pool } from 'pg';
import { memberships, projects, tenants, users } from '../src/db/schema';
import { TenantDbService } from '../src/db/tenant-db.service';

// Teste de isolamento multi-tenant (obrigatorio pelo CLAUDE.md):
// - seed roda como crm_ia (owner/superuser, bypassa RLS) para montar o cenario;
// - asserts rodam como app_user via TenantDbService — o mesmo caminho do app.
// Requer o postgres do docker compose de pe e migrations aplicadas.

const MIGRATION_DATABASE_URL =
  process.env.MIGRATION_DATABASE_URL ??
  'postgresql://crm_ia:change-me@localhost:5432/crm_ia';
const APP_DATABASE_URL =
  process.env.APP_DATABASE_URL ??
  'postgresql://app_user:app-change-me@localhost:5432/crm_ia';

jest.setTimeout(30000);

// Drizzle envolve o erro do Postgres (DrizzleQueryError → cause). Anda a
// cadeia de causes ate a mensagem raiz para o assert.
function rootMessage(error: unknown): string {
  let current: unknown = error;
  let message = '';
  const seen = new Set<unknown>();
  while (current instanceof Error && !seen.has(current)) {
    seen.add(current);
    message = current.message;
    current = current.cause;
  }
  return message;
}

async function expectRejection(
  promise: Promise<unknown>,
  pattern: RegExp,
): Promise<void> {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).not.toBeNull();
  expect(rootMessage(error)).toMatch(pattern);
}

describe('RLS tenant isolation', () => {
  let admin: Pool;
  let appPool: Pool;
  let service: TenantDbService;

  let tenantA: string;
  let tenantB: string;
  let userA: string;
  let userB: string;
  let projectA: string;
  let projectB: string;

  async function cleanup(): Promise<void> {
    await admin.query(`DELETE FROM projects WHERE name LIKE 'rls-test %'`);
    await admin.query(
      `DELETE FROM memberships WHERE tenant_id IN (SELECT id FROM tenants WHERE slug LIKE 'rls-test-%')`,
    );
    await admin.query(`DELETE FROM users WHERE email LIKE 'rls-test-%'`);
    await admin.query(`DELETE FROM tenants WHERE slug LIKE 'rls-test-%'`);
  }

  beforeAll(async () => {
    admin = new Pool({ connectionString: MIGRATION_DATABASE_URL });
    appPool = new Pool({ connectionString: APP_DATABASE_URL, max: 1 });
    service = new TenantDbService();
    await cleanup();

    const seeded = await admin.query<{ id: string }>(
      `INSERT INTO tenants (name, slug) VALUES
         ('RLS Test A', 'rls-test-a'), ('RLS Test B', 'rls-test-b')
       RETURNING id`,
    );
    [tenantA, tenantB] = [seeded.rows[0].id, seeded.rows[1].id];

    const seededUsers = await admin.query<{ id: string }>(
      `INSERT INTO users (email, name, password_hash) VALUES
         ('rls-test-a@example.com', 'User A', 'unused-in-this-test'),
         ('rls-test-b@example.com', 'User B', 'unused-in-this-test')
       RETURNING id`,
    );
    [userA, userB] = [seededUsers.rows[0].id, seededUsers.rows[1].id];

    await admin.query(
      `INSERT INTO memberships (tenant_id, user_id, role_id)
       SELECT t.tenant_id, t.user_id, r.id
       FROM (VALUES ($1::uuid, $2::uuid), ($3::uuid, $4::uuid)) AS t(tenant_id, user_id)
       CROSS JOIN (SELECT id FROM roles WHERE slug = 'member') r`,
      [tenantA, userA, tenantB, userB],
    );

    const seededProjects = await admin.query<{ id: string }>(
      `INSERT INTO projects (tenant_id, name) VALUES
         ($1, 'rls-test A1'), ($2, 'rls-test B1')
       RETURNING id`,
      [tenantA, tenantB],
    );
    [projectA, projectB] = [
      seededProjects.rows[0].id,
      seededProjects.rows[1].id,
    ];
  });

  afterAll(async () => {
    await cleanup();
    await admin.end();
    await appPool.end();
    await service.onModuleDestroy();
  });

  it('tenant A only sees its own projects', async () => {
    const rows = await service.withTenant(tenantA, (tx) =>
      tx.select().from(projects),
    );
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.tenantId === tenantA)).toBe(true);
    expect(rows.some((r) => r.id === projectA)).toBe(true);
    expect(rows.some((r) => r.id === projectB)).toBe(false);
  });

  it('tenant A cannot read a tenant B project by id', async () => {
    const rows = await service.withTenant(tenantA, (tx) =>
      tx.select().from(projects).where(eq(projects.id, projectB)),
    );
    expect(rows).toHaveLength(0);
  });

  it('tenant A can write its own project (positive control)', async () => {
    const inserted = await service.withTenant(tenantA, (tx) =>
      tx
        .insert(projects)
        .values({ tenantId: tenantA, name: 'rls-test A2' })
        .returning(),
    );
    expect(inserted).toHaveLength(1);
    expect(inserted[0].tenantId).toBe(tenantA);
  });

  it('tenant A cannot INSERT a project for tenant B (WITH CHECK)', async () => {
    await expectRejection(
      service.withTenant(tenantA, (tx) =>
        tx
          .insert(projects)
          .values({ tenantId: tenantB, name: 'rls-test intruso' }),
      ),
      /row-level security/,
    );
  });

  it('tenant A cannot UPDATE a tenant B project (0 rows)', async () => {
    const updated = await service.withTenant(tenantA, (tx) =>
      tx
        .update(projects)
        .set({ name: 'rls-test hacked' })
        .where(eq(projects.id, projectB))
        .returning(),
    );
    expect(updated).toHaveLength(0);
    const check = await admin.query<{ name: string }>(
      'SELECT name FROM projects WHERE id = $1',
      [projectB],
    );
    expect(check.rows[0].name).toBe('rls-test B1');
  });

  it('tenant A cannot DELETE a tenant B project (0 rows)', async () => {
    const deleted = await service.withTenant(tenantA, (tx) =>
      tx.delete(projects).where(eq(projects.id, projectB)).returning(),
    );
    expect(deleted).toHaveLength(0);
  });

  it('tenant A only sees its own tenant row', async () => {
    const rows = await service.withTenant(tenantA, (tx) =>
      tx.select().from(tenants),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(tenantA);
  });

  it('tenant A only sees users with membership in A', async () => {
    const rows = await service.withTenant(tenantA, (tx) =>
      tx.select().from(users),
    );
    const ids = rows.map((r) => r.id);
    expect(ids).toContain(userA);
    expect(ids).not.toContain(userB);
  });

  it('without tenant context, app_user reads zero rows (fail-closed)', async () => {
    const direct = await appPool.query('SELECT * FROM projects');
    expect(direct.rows).toHaveLength(0);
    const directTenants = await appPool.query('SELECT * FROM tenants');
    expect(directTenants.rows).toHaveLength(0);
  });

  it('app_user cannot write tables without GRANT (tenants)', async () => {
    await expectRejection(
      service.withTenant(tenantA, (tx) =>
        tx
          .insert(tenants)
          .values({ name: 'Intruso', slug: 'rls-test-intruso' }),
      ),
      /permission denied/,
    );
  });

  it('memberships insert is restricted to the member role (defense in depth, F0-T3)', async () => {
    // memberships tem GRANT INSERT (usado pelo signup), mas a policy trava
    // role_id no papel 'member' — nem um bug no service conseguiria
    // self-promover a admin/manager via essa via.
    await expectRejection(
      service.withTenant(tenantA, (tx) =>
        tx
          .insert(memberships)
          .values({ tenantId: tenantA, userId: userA, roleId: userA }),
      ),
      /row-level security/,
    );
  });

  it('tenant context does not leak outside the transaction (is_local)', async () => {
    const client = await appPool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.current_tenant', $1, true)`, [
        tenantA,
      ]);
      const inside = await client.query<{ v: string | null }>(
        `SELECT current_setting('app.current_tenant', true) AS v`,
      );
      expect(inside.rows[0].v).toBe(tenantA);
      await client.query('COMMIT');
      const outside = await client.query<{ v: string | null }>(
        `SELECT current_setting('app.current_tenant', true) AS v`,
      );
      expect(outside.rows[0].v ?? '').toBe('');
    } finally {
      client.release();
    }
  });

  it('withTenant rejects a non-uuid tenantId before touching the database', async () => {
    await expect(
      service.withTenant(`'; DROP TABLE projects; --`, (tx) =>
        tx.select().from(projects),
      ),
    ).rejects.toThrow(/tenantId invalido/);
  });
});
