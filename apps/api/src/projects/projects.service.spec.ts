import type { EventEnvelope } from '@crm-ia/shared';
import { Role } from '../authz/role';
import type { EventPublisher } from '../bus/event-bus.interface';
import { OutboundContextService } from '../context/outbound-context.service';
import { TenantContextService } from '../context/tenant-context.service';
import type { TenantDbService, TenantTx } from '../db/tenant-db.service';
import { ProjectsService } from './projects.service';

const TENANT_ID = 'tenant-1';
const PRINCIPAL = {
  userId: 'user-1',
  tenantId: TENANT_ID,
  role: Role.OPERATOR,
};

// Fake minimo de TenantDbService: so o subconjunto usado por
// ProjectsService.create (withTenant + insert().values().returning()).
function fakeTenantDb(createdRow: unknown): TenantDbService {
  const tx = {
    insert: () => ({
      values: () => ({
        returning: () => Promise.resolve([createdRow]),
      }),
    }),
  } as unknown as TenantTx;

  return {
    withTenant: jest.fn((_tenantId: string, fn: (tx: TenantTx) => unknown) =>
      fn(tx),
    ),
  } as unknown as TenantDbService;
}

describe('ProjectsService', () => {
  it('publishes a project.created event with the tenant-scoped envelope after insert', async () => {
    const created = { id: 'project-1', name: 'Novo projeto' };
    const tenantDb = fakeTenantDb(created);

    const published: Array<{
      topic: string;
      envelope: EventEnvelope<unknown>;
    }> = [];
    const publishMock = jest.fn(
      (topic: string, envelope: EventEnvelope<unknown>) => {
        published.push({ topic, envelope });
        return Promise.resolve();
      },
    );
    const eventBus: EventPublisher = { publish: publishMock };

    const tenantContext = new TenantContextService();
    const outboundContext = new OutboundContextService(tenantContext);
    const service = new ProjectsService(
      tenantDb,
      tenantContext,
      outboundContext,
      eventBus,
    );

    const result = await tenantContext.run(PRINCIPAL, () =>
      service.create({ name: 'Novo projeto' }),
    );

    expect(result).toBe(created);
    expect(published).toHaveLength(1);
    expect(published[0].topic).toBe('project.created');
    expect(published[0].envelope.type).toBe('project.created');
    expect(published[0].envelope.tenantId).toBe(TENANT_ID);
    expect(published[0].envelope.payload).toEqual({
      projectId: 'project-1',
      name: 'Novo projeto',
    });
    expect(published[0].envelope.eventId).toEqual(expect.any(String));
  });

  it('does not publish without tenant context (getTenantId fails closed)', async () => {
    const tenantDb = fakeTenantDb(undefined);
    const publishMock = jest.fn(() => Promise.resolve());
    const eventBus: EventPublisher = { publish: publishMock };
    const tenantContext = new TenantContextService();
    const outboundContext = new OutboundContextService(tenantContext);
    const service = new ProjectsService(
      tenantDb,
      tenantContext,
      outboundContext,
      eventBus,
    );

    await expect(service.create({ name: 'x' })).rejects.toThrow(
      /Sem contexto de tenant/,
    );
    expect(publishMock).not.toHaveBeenCalled();
  });
});
