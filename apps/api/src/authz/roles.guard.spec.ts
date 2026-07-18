import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Role } from './role';
import { RolesGuard } from './roles.guard';

function contextWith(user: unknown): ExecutionContext {
  return {
    switchToHttp: () => ({ getRequest: () => ({ user }) }),
    getHandler: () => undefined,
    getClass: () => undefined,
  } as unknown as ExecutionContext;
}

function guardRequiring(requiredRole: Role | undefined): RolesGuard {
  const reflector = {
    getAllAndOverride: () => requiredRole,
  } as unknown as Reflector;
  return new RolesGuard(reflector);
}

const ALL_ROLES = [Role.ADMIN, Role.MANAGER, Role.OPERATOR, Role.USER];

describe('RolesGuard', () => {
  it('allows any authenticated user when no @Roles is set', () => {
    const guard = guardRequiring(undefined);
    for (const role of ALL_ROLES) {
      expect(guard.canActivate(contextWith({ role }))).toBe(true);
    }
  });

  // Matriz papel x exigencia: hierarquico, rank(actual) >= rank(required).
  const matrix: Array<[Role, Role[], Role[]]> = [
    // required, allowed, denied
    [Role.USER, [Role.ADMIN, Role.MANAGER, Role.OPERATOR, Role.USER], []],
    [Role.OPERATOR, [Role.ADMIN, Role.MANAGER, Role.OPERATOR], [Role.USER]],
    [Role.MANAGER, [Role.ADMIN, Role.MANAGER], [Role.OPERATOR, Role.USER]],
    [Role.ADMIN, [Role.ADMIN], [Role.MANAGER, Role.OPERATOR, Role.USER]],
  ];

  it.each(matrix)(
    'required=%s: allows higher-or-equal, denies lower',
    (required, allowed, denied) => {
      const guard = guardRequiring(required);
      for (const role of allowed) {
        expect(guard.canActivate(contextWith({ role }))).toBe(true);
      }
      for (const role of denied) {
        expect(() => guard.canActivate(contextWith({ role }))).toThrow(
          ForbiddenException,
        );
      }
    },
  );

  it('denies when the principal is missing or carries an unknown role', () => {
    const guard = guardRequiring(Role.USER);
    expect(() => guard.canActivate(contextWith(undefined))).toThrow(
      ForbiddenException,
    );
    expect(() => guard.canActivate(contextWith({ role: 'superuser' }))).toThrow(
      ForbiddenException,
    );
  });
});
