import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import type { Request } from 'express';
import { Observable } from 'rxjs';
import { isRole } from '../authz/role';
import type { AccessTokenPayload } from '../auth/token.service';
import {
  TenantContextService,
  type TenantPrincipal,
} from './tenant-context.service';

// Interceptor global. Roda DEPOIS dos guards (req.user ja preenchido pelo
// JwtAuthGuard) e executa o handler dentro do AsyncLocalStorage, deixando o
// principal disponivel para todo o codigo de negocio da request. Rotas publicas
// sem req.user NEM internalPrincipal seguem sem contexto — e la nao ha
// operacao de negocio.
@Injectable()
export class TenantContextInterceptor implements NestInterceptor {
  constructor(private readonly tenantContext: TenantContextService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const request = context
      .switchToHttp()
      .getRequest<Request & { internalPrincipal?: TenantPrincipal }>();
    const user = request.user as AccessTokenPayload | undefined;

    // Chamada server-to-server (F1-T6: InternalServiceGuard) nao tem JWT —
    // o principal vem do X-Tenant-Id validado pelo guard, nao de um token.
    const principal: TenantPrincipal | undefined =
      user && isRole(user.role)
        ? { userId: user.sub, tenantId: user.tenantId, role: user.role }
        : request.internalPrincipal;

    if (!principal) {
      return next.handle();
    }

    return new Observable((subscriber) => {
      this.tenantContext.run(principal, () => {
        next.handle().subscribe(subscriber);
      });
    });
  }
}
