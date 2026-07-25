import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { EVENT_BUS, type EventPublisher } from '../bus/event-bus.interface';
import { TenantContextService } from '../context/tenant-context.service';
import { OutboundContextService } from '../context/outbound-context.service';
import { projects } from '../db/schema';
import { PG_FOREIGN_KEY_VIOLATION, pgErrorCode } from '../db/pg-error';
import { TenantDbService } from '../db/tenant-db.service';
import type { CreateProjectDto } from './dto/create-project.dto';
import type { UpdateProjectDto } from './dto/update-project.dto';

const PROJECT_CREATED_TOPIC = 'project.created';

// Recurso de negocio de demonstracao. Todo acesso passa por withTenant com o
// tenantId lido do contexto ambiente (getTenantId lanca se ausente) — nenhuma
// query de negocio sem tenant. O RLS e a segunda camada de isolamento.
@Injectable()
export class ProjectsService {
  constructor(
    private readonly tenantDb: TenantDbService,
    private readonly tenantContext: TenantContextService,
    private readonly outboundContext: OutboundContextService,
    @Inject(EVENT_BUS) private readonly eventBus: EventPublisher,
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

  // Leitura pontual (F1-T6: usado pela tool MCP get_project). Mesmo filtro
  // duplo tenantId+id das mutacoes — RLS e a segunda camada, nao a unica.
  async findOne(id: string) {
    const tenantId = this.tenantId;
    const [row] = await this.tenantDb.withTenant(tenantId, (tx) =>
      tx
        .select()
        .from(projects)
        .where(and(eq(projects.id, id), eq(projects.tenantId, tenantId))),
    );
    if (!row) {
      throw new NotFoundException('Projeto nao encontrado');
    }
    return row;
  }

  async create(dto: CreateProjectDto) {
    const tenantId = this.tenantId;
    const created = await this.tenantDb.withTenant(tenantId, async (tx) => {
      try {
        const [row] = await tx
          .insert(projects)
          .values({
            tenantId,
            name: dto.name,
            description: dto.description,
            folderId: dto.folderId ?? null,
          })
          .returning();
        return row;
      } catch (error) {
        if (pgErrorCode(error) === PG_FOREIGN_KEY_VIOLATION) {
          throw new NotFoundException('Pasta nao encontrada');
        }
        throw error;
      }
    });

    // Publicado APOS a transacao commitar (nao dentro do withTenant) — nao
    // faz sentido anunciar um evento de uma linha que pode nao ter persistido.
    // Trade-off conhecido: se o publish falhar aqui, a linha ja existe no
    // Postgres mas o evento nao sai (nao ha outbox transacional nesta tarefa;
    // fica para quando um consumidor real tornar essa garantia necessaria).
    const envelope = this.outboundContext.buildEventEnvelope(
      PROJECT_CREATED_TOPIC,
      {
        projectId: created.id,
        name: created.name,
      },
    );
    await this.eventBus.publish(PROJECT_CREATED_TOPIC, envelope);

    return created;
  }

  async update(id: string, dto: UpdateProjectDto) {
    const tenantId = this.tenantId;
    return this.tenantDb.withTenant(tenantId, async (tx) => {
      try {
        const [updated] = await tx
          .update(projects)
          .set({
            name: dto.name,
            description: dto.description,
            folderId: dto.folderId === undefined ? undefined : dto.folderId,
            updatedAt: new Date(),
          })
          .where(and(eq(projects.id, id), eq(projects.tenantId, tenantId)))
          .returning();
        if (!updated) {
          throw new NotFoundException('Projeto nao encontrado');
        }
        return updated;
      } catch (error) {
        if (pgErrorCode(error) === PG_FOREIGN_KEY_VIOLATION) {
          throw new NotFoundException('Pasta nao encontrada');
        }
        throw error;
      }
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
