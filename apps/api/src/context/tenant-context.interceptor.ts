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
import { TenantContextService } from './tenant-context.service';

// Interceptor global. Roda DEPOIS dos guards (req.user ja preenchido pelo
// JwtAuthGuard) e executa o handler dentro do AsyncLocalStorage, deixando o
// principal disponivel para todo o codigo de negocio da request. Rotas publicas
// (sem req.user) seguem sem contexto — e la nao ha operacao de negocio.
@Injectable()
export class TenantContextInterceptor implements NestInterceptor {
  constructor(private readonly tenantContext: TenantContextService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const request = context.switchToHttp().getRequest<Request>();
    const user = request.user as AccessTokenPayload | undefined;

    if (!user || !isRole(user.role)) {
      return next.handle();
    }

    const principal = {
      userId: user.sub,
      tenantId: user.tenantId,
      role: user.role,
    };
    return new Observable((subscriber) => {
      this.tenantContext.run(principal, () => {
        next.handle().subscribe(subscriber);
      });
    });
  }
}
