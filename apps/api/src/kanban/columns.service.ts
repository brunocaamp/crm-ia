import {
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { and, asc, eq, sql } from 'drizzle-orm';
import { EVENT_BUS, type EventPublisher } from '../bus/event-bus.interface';
import { OutboundContextService } from '../context/outbound-context.service';
import { TenantContextService } from '../context/tenant-context.service';
import { boardColumns, boards, cards } from '../db/schema';
import { TenantDbService, type TenantTx } from '../db/tenant-db.service';
import type { CreateColumnDto } from './dto/create-column.dto';
import type { UpdateColumnDto } from './dto/update-column.dto';
import { KanbanRealtimeService } from './kanban-realtime.service';
import {
  COLUMN_CREATED_TOPIC,
  COLUMN_DELETED_TOPIC,
  COLUMN_UPDATED_TOPIC,
  type ColumnEventPayload,
} from './kanban.events';

// Colunas (estagios) de um board. `position` e inteiro contiguo por board,
// reindexado ao mover. Estrutura organizacional: matriz de RBAC como boards.
@Injectable()
export class ColumnsService {
  constructor(
    private readonly tenantDb: TenantDbService,
    private readonly tenantContext: TenantContextService,
    private readonly outboundContext: OutboundContextService,
    @Inject(EVENT_BUS) private readonly eventBus: EventPublisher,
    private readonly realtime: KanbanRealtimeService,
  ) {}

  private get tenantId(): string {
    return this.tenantContext.getTenantId();
  }

  async list(boardId: string) {
    const tenantId = this.tenantId;
    return this.tenantDb.withTenant(tenantId, async (tx) => {
      await this.assertBoard(tx, boardId);
      return tx
        .select()
        .from(boardColumns)
        .where(eq(boardColumns.boardId, boardId))
        .orderBy(asc(boardColumns.position));
    });
  }

  async create(boardId: string, dto: CreateColumnDto) {
    const tenantId = this.tenantId;
    const created = await this.tenantDb.withTenant(tenantId, async (tx) => {
      await this.assertBoard(tx, boardId);
      const nextPosition = await this.nextPosition(tx, boardId);
      const [row] = await tx
        .insert(boardColumns)
        .values({
          tenantId,
          boardId,
          name: dto.name,
          position: nextPosition,
        })
        .returning();
      return row;
    });

    await this.publish(COLUMN_CREATED_TOPIC, {
      boardId,
      columnId: created.id,
    });
    return created;
  }

  async update(boardId: string, id: string, dto: UpdateColumnDto) {
    const tenantId = this.tenantId;
    const updated = await this.tenantDb.withTenant(tenantId, async (tx) => {
      await this.assertBoard(tx, boardId);
      await this.loadColumn(tx, boardId, id);

      if (dto.name !== undefined) {
        await tx
          .update(boardColumns)
          .set({ name: dto.name, updatedAt: new Date() })
          .where(eq(boardColumns.id, id));
      }

      // Reordena o board inteiro quando `position` vem no corpo: remove a coluna
      // da ordem atual, reinsere na posicao pedida (clamp) e reescreve 0..n.
      if (dto.position !== undefined) {
        await this.reindex(tx, boardId, id, dto.position);
      }

      return this.loadColumn(tx, boardId, id);
    });

    await this.publish(COLUMN_UPDATED_TOPIC, { boardId, columnId: id });
    return updated;
  }

  async remove(boardId: string, id: string): Promise<void> {
    const tenantId = this.tenantId;
    await this.tenantDb.withTenant(tenantId, async (tx) => {
      await this.assertBoard(tx, boardId);
      await this.loadColumn(tx, boardId, id);

      const [{ count }] = await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(cards)
        .where(eq(cards.columnId, id));
      if (count > 0) {
        throw new ConflictException(
          'Coluna nao esta vazia — mova ou remova os cards antes de apaga-la',
        );
      }

      await tx.delete(boardColumns).where(eq(boardColumns.id, id));
      // Fecha o buraco deixado na ordem (0..n) para manter as posicoes contiguas.
      await this.compact(tx, boardId);
    });

    await this.publish(COLUMN_DELETED_TOPIC, { boardId, columnId: id });
  }

  private async assertBoard(tx: TenantTx, boardId: string): Promise<void> {
    const [board] = await tx
      .select({ id: boards.id })
      .from(boards)
      .where(eq(boards.id, boardId));
    if (!board) {
      throw new NotFoundException('Board nao encontrado');
    }
  }

  private async loadColumn(tx: TenantTx, boardId: string, id: string) {
    const [column] = await tx
      .select()
      .from(boardColumns)
      .where(and(eq(boardColumns.id, id), eq(boardColumns.boardId, boardId)));
    if (!column) {
      throw new NotFoundException('Coluna nao encontrada');
    }
    return column;
  }

  private async nextPosition(tx: TenantTx, boardId: string): Promise<number> {
    const [{ next }] = await tx
      .select({
        next: sql<number>`coalesce(max(${boardColumns.position}), -1) + 1`,
      })
      .from(boardColumns)
      .where(eq(boardColumns.boardId, boardId));
    return next;
  }

  // Reescreve as posicoes das colunas do board para 0..n com `movedId` no indice
  // `target` (clamp em [0, n-1]). Uma UPDATE por coluna que mudou de posicao.
  private async reindex(
    tx: TenantTx,
    boardId: string,
    movedId: string,
    target: number,
  ): Promise<void> {
    const ordered = await tx
      .select({ id: boardColumns.id, position: boardColumns.position })
      .from(boardColumns)
      .where(eq(boardColumns.boardId, boardId))
      .orderBy(asc(boardColumns.position));

    const withoutMoved = ordered.filter((c) => c.id !== movedId);
    const clamped = Math.max(0, Math.min(target, withoutMoved.length));
    withoutMoved.splice(clamped, 0, { id: movedId, position: -1 });

    await this.writePositions(tx, withoutMoved, ordered);
  }

  // Fecha buracos apos delete: reescreve 0..n na ordem atual.
  private async compact(tx: TenantTx, boardId: string): Promise<void> {
    const ordered = await tx
      .select({ id: boardColumns.id, position: boardColumns.position })
      .from(boardColumns)
      .where(eq(boardColumns.boardId, boardId))
      .orderBy(asc(boardColumns.position));
    await this.writePositions(tx, ordered, ordered);
  }

  private async writePositions(
    tx: TenantTx,
    desired: Array<{ id: string }>,
    current: Array<{ id: string; position: number }>,
  ): Promise<void> {
    const currentById = new Map(current.map((c) => [c.id, c.position]));
    for (let index = 0; index < desired.length; index++) {
      if (currentById.get(desired[index].id) === index) {
        continue;
      }
      await tx
        .update(boardColumns)
        .set({ position: index, updatedAt: new Date() })
        .where(eq(boardColumns.id, desired[index].id));
    }
  }

  // Bus duravel + fan-out efemero de realtime, mesmo envelope (ver BoardsService).
  private async publish(
    topic: string,
    payload: ColumnEventPayload,
  ): Promise<void> {
    const envelope = this.outboundContext.buildEventEnvelope(topic, payload);
    await this.eventBus.publish(topic, envelope);
    await this.realtime.emit(envelope);
  }
}
