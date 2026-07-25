import {
  BadRequestException,
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import type { Request } from 'express';
import { Role } from '../authz/role';
import type { TenantPrincipal } from '../context/tenant-context.service';

// Fronteira de auth server-to-server (services/ai -> apps/api), sem JWT de
// usuario (o chamador e o proprio AI service, nao uma pessoa logada).
// Fail-closed: token ausente/errado OU env nao configurada -> 401 (nunca abre
// por omissao). Tenant vem do header (nao ha sessao pra extrair) — ausencia de
// X-Tenant-Id -> 400 (erro do chamador, nao de auth).
@Injectable()
export class InternalServiceGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const request = context
      .switchToHttp()
      .getRequest<Request & { internalPrincipal?: TenantPrincipal }>();

    const expected = process.env.INTERNAL_SERVICE_TOKEN;
    const provided = request.header('x-internal-token');
    if (!expected || !provided || provided !== expected) {
      throw new UnauthorizedException('token de servico interno invalido');
    }

    const tenantId = request.header('x-tenant-id');
    if (!tenantId) {
      throw new BadRequestException('header X-Tenant-Id e obrigatorio');
    }

    request.internalPrincipal = {
      userId: 'internal:ai-service',
      tenantId,
      role: Role.USER,
    };
    return true;
  }
}
