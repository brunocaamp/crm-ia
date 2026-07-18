import { Injectable, NotFoundException } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { TenantContextService } from '../context/tenant-context.service';
import { projects } from '../db/schema';
import { TenantDbService } from '../db/tenant-db.service';
import type { CreateProjectDto } from './dto/create-project.dto';
import type { UpdateProjectDto } from './dto/update-project.dto';

// Recurso de negocio de demonstracao. Todo acesso passa por withTenant com o
// tenantId lido do contexto ambiente (getTenantId lanca se ausente) — nenhuma
// query de negocio sem tenant. O RLS e a segunda camada de isolamento.
@Injectable()
export class ProjectsService {
  constructor(
    private readonly tenantDb: TenantDbService,
    private readonly tenantContext: TenantContextService,
  ) {}

  private get tenantId(): string {
    return this.tenantContext.getTenantId();
  }

  async list() {
    const tenantId = this.tenantId;
    return this.tenantDb.withTenant(tenantId, (tx) =>
      tx.select().from(projects),
    );
  }

  async create(dto: CreateProjectDto) {
    const tenantId = this.tenantId;
    return this.tenantDb.withTenant(tenantId, async (tx) => {
      const [created] = await tx
        .insert(projects)
        .values({ tenantId, name: dto.name, description: dto.description })
        .returning();
      return created;
    });
  }

  async update(id: string, dto: UpdateProjectDto) {
    const tenantId = this.tenantId;
    return this.tenantDb.withTenant(tenantId, async (tx) => {
      const [updated] = await tx
        .update(projects)
        .set({
          name: dto.name,
          description: dto.description,
          updatedAt: new Date(),
        })
        .where(and(eq(projects.id, id), eq(projects.tenantId, tenantId)))
        .returning();
      if (!updated) {
        throw new NotFoundException('Projeto nao encontrado');
      }
      return updated;
    });
  }

  async remove(id: string): Promise<void> {
    const tenantId = this.tenantId;
    await this.tenantDb.withTenant(tenantId, async (tx) => {
      const [deleted] = await tx
        .delete(projects)
        .where(and(eq(projects.id, id), eq(projects.tenantId, tenantId)))
        .returning({ id: projects.id });
      if (!deleted) {
        throw new NotFoundException('Projeto nao encontrado');
      }
    });
  }
}
