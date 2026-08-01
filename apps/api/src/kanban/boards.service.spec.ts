import type { EventEnvelope } from '@crm-ia/shared';
import { Role } from '../authz/role';
import type { EventPublisher } from '../bus/event-bus.interface';
import { OutboundContextService } from '../context/outbound-context.service';
import { TenantContextService } from '../context/tenant-context.service';
import type { TenantDbService, TenantTx } from '../db/tenant-db.service';
import { BoardsService } from './boards.service';
import type { KanbanRealtimeService } from './kanban-realtime.service';

const TENANT_ID = '11111111-1111-1111-1111-111111111111';
const PRINCIPAL = {
  userId: 'user-1',
  tenantId: TENANT_ID,
  role: Role.OPERATOR,
};

// Fake minimo: so o subconjunto usado por BoardsService.create
// (withTenant + insert().values().returning()). O resto (ordenacao, RLS) e
// coberto pelo e2e contra Postgres real.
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
  // Realtime e best-effort e ortogonal ao que este spec prova (envelope no bus
  // duravel). Emit no-op captura a chamada sem tocar Redis.
  const realtime = {
    emit: jest.fn(() => Promise.resolve()),
  } as unknown as KanbanRealtimeService;
  const service = new BoardsService(
    tenantDb,
    tenantContext,
    outboundContext,
    eventBus,
    realtime,
  );
  return { service, published, tenantContext, eventBus, realtime };
}

describe('BoardsService', () => {
  it('publishes kanban.board.created with the tenant-scoped envelope after insert', async () => {
    const created = { id: 'board-1', name: 'Sprint' };
    const { service, published, tenantContext } = makeService(
      fakeTenantDb(created),
    );

    const result = await tenantContext.run(PRINCIPAL, () =>
      service.create({ name: 'Sprint' }),
    );

    expect(result).toBe(created);
    expect(published).toHaveLength(1);
    expect(published[0].topic).toBe('kanban.board.created');
    expect(published[0].envelope.type).toBe('kanban.board.created');
    expect(published[0].envelope.tenantId).toBe(TENANT_ID);
    expect(published[0].envelope.payload).toEqual({ boardId: 'board-1' });
    expect(published[0].envelope.eventId).toEqual(expect.any(String));
  });

  it('does not publish without tenant context (getTenantId fails closed)', async () => {
    const { service, published } = makeService(fakeTenantDb(undefined));

    await expect(service.create({ name: 'x' })).rejects.toThrow(
      /Sem contexto de tenant/,
    );
    expect(published).toHaveLength(0);
  });
});
