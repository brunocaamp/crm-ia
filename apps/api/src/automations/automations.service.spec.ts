import type { EventEnvelope } from '@crm-ia/shared';
import { Role } from '../authz/role';
import type { EventPublisher } from '../bus/event-bus.interface';
import { OutboundContextService } from '../context/outbound-context.service';
import { TenantContextService } from '../context/tenant-context.service';
import type { TenantDbService, TenantTx } from '../db/tenant-db.service';
import { AutomationsService } from './automations.service';

const TENANT_ID = '11111111-1111-1111-1111-111111111111';
const PRINCIPAL = {
  userId: 'user-1',
  tenantId: TENANT_ID,
  role: Role.OPERATOR,
};

const VALID_SPEC = {
  trigger: { type: 'cron', expression: '0 9 * * 1' },
  source: 'meta_ads',
  metric: 'spend',
  condition: { operator: 'gt', threshold: 1000 },
  action: { type: 'notify', message: 'alto' },
  channels: ['email'],
  scope: {},
};

// Fake mínimo do subconjunto usado por AutomationsService.create: count (limite),
// insert da automação (returning) e insert da versão (awaited). O resto (RLS,
// versionamento real) é coberto pelo e2e contra Postgres.
function fakeTenantDb(
  createdRow: Record<string, unknown> | undefined,
): TenantDbService {
  const tx = {
    select: () => ({ from: () => Promise.resolve([{ count: 0 }]) }),
    insert: () => ({
      values: (vals: Record<string, unknown>) =>
        Object.assign(Promise.resolve([{}]), {
          returning: () =>
            Promise.resolve([createdRow ?? { id: 'auto-1', ...vals }]),
        }),
    }),
  } as unknown as TenantTx;

  return {
    withTenant: jest.fn((_tenantId: string, fn: (tx: TenantTx) => unknown) =>
      fn(tx),
    ),
  } as unknown as TenantDbService;
}

function makeService(tenantDb: TenantDbService) {
  const published: Array<{ topic: string; envelope: EventEnvelope<unknown> }> =
    [];
  const eventBus: EventPublisher = {
    publish: jest.fn((topic: string, envelope: EventEnvelope<unknown>) => {
      published.push({ topic, envelope });
      return Promise.resolve();
    }),
  };
  const tenantContext = new TenantContextService();
  const outboundContext = new OutboundContextService(tenantContext);
  const service = new AutomationsService(
    tenantDb,
    tenantContext,
    outboundContext,
    eventBus,
  );
  return { service, published, tenantContext, eventBus };
}

describe('AutomationsService', () => {
  it('publishes automation.created with the tenant-scoped envelope after insert', async () => {
    const created = { id: 'auto-1', name: 'Gasto alto' };
    const { service, published, tenantContext } = makeService(
      fakeTenantDb(created),
    );

    const result = await tenantContext.run(PRINCIPAL, () =>
      service.create({ name: 'Gasto alto', spec: VALID_SPEC }),
    );

    expect(result).toBe(created);
    expect(published).toHaveLength(1);
    expect(published[0].topic).toBe('automation.created');
    expect(published[0].envelope.type).toBe('automation.created');
    expect(published[0].envelope.tenantId).toBe(TENANT_ID);
    expect(published[0].envelope.payload).toEqual({ automationId: 'auto-1' });
  });

  it('rejects an invalid spec with a clear error before touching the bus', async () => {
    const { service, tenantContext, published } = makeService(
      fakeTenantDb(undefined),
    );

    await expect(
      tenantContext.run(PRINCIPAL, () =>
        service.create({
          name: 'x',
          spec: { ...VALID_SPEC, metric: 'nao_existe' },
        }),
      ),
    ).rejects.toThrow(/spec de automacao invalida/i);
    expect(published).toHaveLength(0);
  });

  it('does not publish without tenant context (getTenantId fails closed)', async () => {
    const { service, published } = makeService(fakeTenantDb(undefined));

    await expect(
      service.create({ name: 'x', spec: VALID_SPEC }),
    ).rejects.toThrow(/Sem contexto de tenant/);
    expect(published).toHaveLength(0);
  });
});
