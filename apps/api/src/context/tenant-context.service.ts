import { AsyncLocalStorage } from 'node:async_hooks';
import { Injectable } from '@nestjs/common';
import { Role } from '../authz/role';

// Principal autenticado da request atual. Preenchido pelo TenantContextInterceptor
// depois que o JwtAuthGuard valida o token.
export interface TenantPrincipal {
  userId: string;
  tenantId: string;
  role: Role;
}

// Contexto de tenant "ambiente" por request via AsyncLocalStorage (node:async_hooks).
// Serviços de negócio leem o tenantId daqui em vez de recebe-lo por parametro,
// garantindo que TODA operacao de dados carregue o tenant da request corrente.
@Injectable()
export class TenantContextService {
  private readonly als = new AsyncLocalStorage<TenantPrincipal>();

  run<T>(principal: TenantPrincipal, fn: () => T): T {
    return this.als.run(principal, fn);
  }

  getPrincipal(): TenantPrincipal | undefined {
    return this.als.getStore();
  }

  // Fail-closed: sem contexto nao ha operacao de negocio. Lançar aqui impede
  // qualquer query "sem tenant" de sair silenciosamente (segunda camada e o
  // RLS fail-closed no banco).
  getTenantId(): string {
    const principal = this.als.getStore();
    if (!principal) {
      throw new Error('Sem contexto de tenant na request corrente');
    }
    return principal.tenantId;
  }
}
