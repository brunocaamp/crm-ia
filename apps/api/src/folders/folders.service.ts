import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { eq, sql } from 'drizzle-orm';
import { TenantContextService } from '../context/tenant-context.service';
import { folders, projects } from '../db/schema';
import { PG_UNIQUE_VIOLATION, pgErrorCode } from '../db/pg-error';
import { TenantDbService, type TenantTx } from '../db/tenant-db.service';
import type { CreateFolderDto } from './dto/create-folder.dto';
import type { UpdateFolderDto } from './dto/update-folder.dto';

// Arvore de pastas (F1-T2). Toda operacao roda sob withTenant (RLS) — o
// tenantId nunca vem de query/body, so do contexto ambiente (mesmo padrao de
// ProjectsService).
@Injectable()
export class FoldersService {
  constructor(
    private readonly tenantDb: TenantDbService,
    private readonly tenantContext: TenantContextService,
  ) {}

  private get tenantId(): string {
    return this.tenantContext.getTenantId();
  }

  // Lista flat (id + parentId) — o cliente monta a arvore. Evita recursao
  // desnecessaria no service para o caso comum de "me de tudo".
  async list() {
    const tenantId = this.tenantId;
    return this.tenantDb.withTenant(tenantId, (tx) =>
      tx.select().from(folders),
    );
  }

  async create(dto: CreateFolderDto) {
    const tenantId = this.tenantId;
    return this.tenantDb.withTenant(tenantId, async (tx) => {
      if (dto.parentId) {
        await this.assertFolderExists(tx, dto.parentId);
      }
      try {
        const [created] = await tx
          .insert(folders)
          .values({ tenantId, parentId: dto.parentId ?? null, name: dto.name })
          .returning();
        return created;
      } catch (error) {
        if (pgErrorCode(error) === PG_UNIQUE_VIOLATION) {
          throw new ConflictException(
            'Ja existe uma pasta com esse nome neste nivel',
          );
        }
        throw error;
      }
    });
  }

  async update(id: string, dto: UpdateFolderDto) {
    const tenantId = this.tenantId;
    return this.tenantDb.withTenant(tenantId, async (tx) => {
      await this.assertFolderExists(tx, id);

      if (dto.parentId !== undefined && dto.parentId !== null) {
        await this.assertFolderExists(tx, dto.parentId);
        await this.assertNoCycle(tx, id, dto.parentId);
      }

      try {
        const [updated] = await tx
          .update(folders)
          .set({
            name: dto.name,
            parentId: dto.parentId === undefined ? undefined : dto.parentId,
            updatedAt: new Date(),
          })
          .where(eq(folders.id, id))
          .returning();
        return updated;
      } catch (error) {
        if (pgErrorCode(error) === PG_UNIQUE_VIOLATION) {
          throw new ConflictException(
            'Ja existe uma pasta com esse nome neste nivel',
          );
        }
        throw error;
      }
    });
  }

  async remove(id: string): Promise<void> {
    const tenantId = this.tenantId;
    await this.tenantDb.withTenant(tenantId, async (tx) => {
      await this.assertFolderExists(tx, id);

      const [{ count: childFolders }] = await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(folders)
        .where(eq(folders.parentId, id));
      const [{ count: childProjects }] = await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(projects)
        .where(eq(projects.folderId, id));
      if (childFolders > 0 || childProjects > 0) {
        throw new ConflictException(
          'Pasta nao esta vazia — mova ou remova subpastas/projetos antes de apagar',
        );
      }

      await tx.delete(folders).where(eq(folders.id, id));
    });
  }

  private async assertFolderExists(tx: TenantTx, id: string): Promise<void> {
    const [row] = await tx
      .select({ id: folders.id })
      .from(folders)
      .where(eq(folders.id, id));
    if (!row) {
      throw new NotFoundException('Pasta nao encontrada');
    }
  }

  // Impede mover uma pasta para dentro de si mesma ou de um descendente dela
  // (cria um ciclo na arvore). CTE recursivo sobe a arvore de descendentes de
  // `folderId`; se `proposedParentId` aparecer nesse conjunto, e ciclo.
  private async assertNoCycle(
    tx: TenantTx,
    folderId: string,
    proposedParentId: string,
  ): Promise<void> {
    if (folderId === proposedParentId) {
      throw new BadRequestException('Uma pasta nao pode ser pai de si mesma');
    }
    const result = await tx.execute<{ id: string }>(sql`
      WITH RECURSIVE descendants AS (
        SELECT id FROM folders WHERE id = ${folderId}
        UNION ALL
        SELECT f.id FROM folders f
        JOIN descendants d ON f.parent_id = d.id
      )
      SELECT 1 FROM descendants WHERE id = ${proposedParentId} LIMIT 1
    `);
    if (result.rows.length > 0) {
      throw new BadRequestException(
        'Nao e possivel mover uma pasta para dentro de um dos seus proprios descendentes',
      );
    }
  }
}
