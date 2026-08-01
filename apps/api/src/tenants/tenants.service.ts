import { Injectable, NotFoundException } from '@nestjs/common';
import { asc, eq } from 'drizzle-orm';
import { TenantContextService } from '../context/tenant-context.service';
import { memberships, roles, tenants, users } from '../db/schema';
import { TenantDbService } from '../db/tenant-db.service';

export interface CurrentTenant {
  id: string;
  name: string;
  slug: string;
}

// Membro do tenant, para atribuir cards (F3-T2) e outros seletores de pessoa.
// `userId` (nao `id` da membership) porque e o que o card guarda em assignee_id.
export interface TenantMember {
  userId: string;
  name: string;
  email: string;
  role: string;
}

// Leitura do tenant corrente para o shell do frontend mostrar um nome amigavel
// (o token/`/auth/me` so carregam o UUID). Segue o padrao de leitura de
// ProjectsService: tenantId vem do contexto ambiente e a query roda sob
// withTenant (RLS). A policy `tenants_isolation_select` ja garante que so a
// linha do tenant corrente e visivel — o eq() e defesa em profundidade.
@Injectable()
export class TenantsService {
  constructor(
    private readonly tenantDb: TenantDbService,
    private readonly tenantContext: TenantContextService,
  ) {}

  async getCurrent(): Promise<CurrentTenant> {
    const tenantId = this.tenantContext.getTenantId();
    const tenant = await this.tenantDb.withTenant(tenantId, async (tx) => {
      const [row] = await tx
        .select({ id: tenants.id, name: tenants.name, slug: tenants.slug })
        .from(tenants)
        .where(eq(tenants.id, tenantId));
      return row;
    });
    if (!tenant) {
      throw new NotFoundException('Tenant nao encontrado');
    }
    return tenant;
  }

  // Membros do tenant corrente. Isolamento por RLS em tres camadas: a policy de
  // SELECT de `memberships` recorta por tenant, `users` so aparece via membership
  // do tenant, e `roles` e catalogo global. Nenhum WHERE de tenant explicito e
  // necessario (nem confiavel) — a policy e a fronteira, como no resto do app.
  async listMembers(): Promise<TenantMember[]> {
    const tenantId = this.tenantContext.getTenantId();
    return this.tenantDb.withTenant(tenantId, (tx) =>
      tx
        .select({
          userId: users.id,
          name: users.name,
          email: users.email,
          role: roles.slug,
        })
        .from(memberships)
        .innerJoin(users, eq(users.id, memberships.userId))
        .innerJoin(roles, eq(roles.id, memberships.roleId))
        .orderBy(asc(users.name)),
    );
  }
}
