import {
  BadRequestException,
  ExecutionContext,
  UnauthorizedException,
} from '@nestjs/common';
import { Role } from '../authz/role';
import { InternalServiceGuard } from './internal-service.guard';

function contextWith(headers: Record<string, string | undefined>): {
  context: ExecutionContext;
  request: { internalPrincipal?: unknown };
} {
  const request: {
    header: (name: string) => string | undefined;
    internalPrincipal?: unknown;
  } = {
    header: (name: string) => headers[name.toLowerCase()],
  };
  const context = {
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;
  return { context, request };
}

describe('InternalServiceGuard', () => {
  const OLD_ENV = process.env.INTERNAL_SERVICE_TOKEN;

  afterEach(() => {
    process.env.INTERNAL_SERVICE_TOKEN = OLD_ENV;
  });

  it('rejects when INTERNAL_SERVICE_TOKEN is not configured (fail-closed)', () => {
    delete process.env.INTERNAL_SERVICE_TOKEN;
    const guard = new InternalServiceGuard();
    const { context } = contextWith({
      'x-internal-token': 'anything',
      'x-tenant-id': 'tenant-1',
    });
    expect(() => guard.canActivate(context)).toThrow(UnauthorizedException);
  });

  it('rejects a missing or wrong token', () => {
    process.env.INTERNAL_SERVICE_TOKEN = 'secret-123';
    const guard = new InternalServiceGuard();

    expect(() =>
      guard.canActivate(contextWith({ 'x-tenant-id': 'tenant-1' }).context),
    ).toThrow(UnauthorizedException);
    expect(() =>
      guard.canActivate(
        contextWith({ 'x-internal-token': 'wrong', 'x-tenant-id': 'tenant-1' })
          .context,
      ),
    ).toThrow(UnauthorizedException);
  });

  it('rejects a valid token without X-Tenant-Id', () => {
    process.env.INTERNAL_SERVICE_TOKEN = 'secret-123';
    const guard = new InternalServiceGuard();
    expect(() =>
      guard.canActivate(
        contextWith({ 'x-internal-token': 'secret-123' }).context,
      ),
    ).toThrow(BadRequestException);
  });

  it('accepts a valid token + tenant and stamps internalPrincipal (role=user)', () => {
    process.env.INTERNAL_SERVICE_TOKEN = 'secret-123';
    const guard = new InternalServiceGuard();
    const { context, request } = contextWith({
      'x-internal-token': 'secret-123',
      'x-tenant-id': 'tenant-42',
    });
    expect(guard.canActivate(context)).toBe(true);
    expect(request.internalPrincipal).toEqual({
      userId: 'internal:ai-service',
      tenantId: 'tenant-42',
      role: Role.USER,
    });
  });
});
