import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import type { AccessTokenPayload } from '../auth/token.service';
import { isRole, Role, roleSatisfies } from './role';
import { ROLES_KEY } from './roles.decorator';

// Guard hierarquico de papel. Roda DEPOIS do JwtAuthGuard (que popula req.user).
// Sem @Roles na rota => libera (basta autenticacao). Com @Roles(minRole) =>
// exige rank(papel do usuario) >= rank(minRole).
@Injectable()
export class RolesGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const requiredRole = this.reflector.getAllAndOverride<Role | undefined>(
      ROLES_KEY,
      [context.getHandler(), context.getClass()],
    );
    if (!requiredRole) {
      return true;
    }

    const request = context.switchToHttp().getRequest<Request>();
    const user = request.user as AccessTokenPayload | undefined;
    if (
      !user ||
      !isRole(user.role) ||
      !roleSatisfies(user.role, requiredRole)
    ) {
      throw new ForbiddenException('Papel insuficiente para esta acao');
    }
    return true;
  }
}
