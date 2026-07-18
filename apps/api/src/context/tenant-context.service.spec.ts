import { Role } from '../authz/role';
import { OutboundContextService } from './outbound-context.service';
import {
  TenantContextService,
  type TenantPrincipal,
} from './tenant-context.service';

const principal: TenantPrincipal = {
  userId: 'user-1',
  tenantId: 'tenant-1',
  role: Role.OPERATOR,
};

describe('TenantContextService', () => {
  let service: TenantContextService;

  beforeEach(() => {
    service = new TenantContextService();
  });

  it('exposes the principal inside run()', () => {
    service.run(principal, () => {
      expect(service.getPrincipal()).toEqual(principal);
      expect(service.getTenantId()).toBe('tenant-1');
    });
  });

  it('has no context outside run()', () => {
    expect(service.getPrincipal()).toBeUndefined();
    expect(() => service.getTenantId()).toThrow(/Sem contexto de tenant/);
  });

  it('isolates context between concurrent runs', async () => {
    const seen: string[] = [];
    await Promise.all([
      new Promise<void>((resolve) =>
        service.run({ ...principal, tenantId: 'A' }, () => {
          setTimeout(() => {
            seen.push(service.getTenantId());
            resolve();
          }, 10);
        }),
      ),
      new Promise<void>((resolve) =>
        service.run({ ...principal, tenantId: 'B' }, () => {
          setTimeout(() => {
            seen.push(service.getTenantId());
            resolve();
          }, 5);
        }),
      ),
    ]);
    expect(seen.sort()).toEqual(['A', 'B']);
  });
});

describe('OutboundContextService', () => {
  let tenantContext: TenantContextService;
  let outbound: OutboundContextService;

  beforeEach(() => {
    tenantContext = new TenantContextService();
    outbound = new OutboundContextService(tenantContext);
  });

  it('stamps the current tenantId on an event envelope', () => {
    tenantContext.run(principal, () => {
      const envelope = outbound.buildEventEnvelope('project.created', {
        name: 'x',
      });
      expect(envelope.tenantId).toBe('tenant-1');
      expect(envelope.type).toBe('project.created');
      expect(envelope.payload).toEqual({ name: 'x' });
      expect(envelope.eventId).toEqual(expect.any(String));
    });
  });

  it('stamps tenantId + userId on an AI request context', () => {
    tenantContext.run(principal, () => {
      expect(outbound.buildAiRequestContext()).toEqual({
        tenantId: 'tenant-1',
        userId: 'user-1',
      });
    });
  });

  it('refuses to build outbound payloads without tenant context', () => {
    expect(() => outbound.buildEventEnvelope('x', {})).toThrow(
      /Sem contexto de tenant/,
    );
    expect(() => outbound.buildAiRequestContext()).toThrow(
      /Sem contexto de tenant/,
    );
  });
});
