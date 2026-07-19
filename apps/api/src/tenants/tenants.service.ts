import { Injectable, NotFoundException } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { TenantContextService } from '../context/tenant-context.service';
import { tenants } from '../db/schema';
import { TenantDbService } from '../db/tenant-db.service';

export interface CurrentTenant {
  id: string;
  name: string;
  slug: string;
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
}
