import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { and, asc, eq, ne, sql } from 'drizzle-orm';
import { EVENT_BUS, type EventPublisher } from '../bus/event-bus.interface';
import { OutboundContextService } from '../context/outbound-context.service';
import { TenantContextService } from '../context/tenant-context.service';
import { boardColumns, boards, cards, memberships } from '../db/schema';
import { TenantDbService, type TenantTx } from '../db/tenant-db.service';
import type { CreateCardDto } from './dto/create-card.dto';
import type { MoveCardDto } from './dto/move-card.dto';
import type { UpdateCardDto } from './dto/update-card.dto';
import { KanbanRealtimeService } from './kanban-realtime.service';
import {
  CARD_CREATED_TOPIC,
  CARD_DELETED_TOPIC,
  CARD_MOVED_TOPIC,
  CARD_UPDATED_TOPIC,
  type CardEventPayload,
  type CardMovedEventPayload,
} from './kanban.events';

// Cards = tarefas. Entidade de trabalho do dia a dia — CRUD e move sao Role.USER
// (qualquer membro do tenant, como conversations/messages), diferente da matriz
// estrutural de boards/colunas. `position` e inteiro contiguo por coluna,
// reindexado ao mover. Mover persiste ordem e emite kanban.card.moved.
@Injectable()
export class CardsService {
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

  // createdBy e so metadado (FK SET NULL). Sob withTenant o principal sempre
  // existe (getTenantId ja lancaria antes), mas cai para null defensivamente.
  private get createdBy(): string | null {
    return this.tenantContext.getPrincipal()?.userId ?? null;
  }

  async list(boardId: string) {
    const tenantId = this.tenantId;
    return this.tenantDb.withTenant(tenantId, async (tx) => {
      await this.assertBoard(tx, boardId);
      return tx
        .select()
        .from(cards)
        .where(eq(cards.boardId, boardId))
        .orderBy(asc(cards.columnId), asc(cards.position));
    });
  }

  async create(boardId: string, dto: CreateCardDto) {
    const tenantId = this.tenantId;
    const createdBy = this.createdBy;
    const created = await this.tenantDb.withTenant(tenantId, async (tx) => {
      await this.assertBoard(tx, boardId);
      await this.assertColumn(tx, boardId, dto.columnId);
      if (dto.assigneeId) {
        await this.assertAssignee(tx, dto.assigneeId);
      }

      const nextPosition = await this.nextPosition(tx, dto.columnId);
      const [row] = await tx
        .insert(cards)
        .values({
          tenantId,
          boardId,
          columnId: dto.columnId,
          title: dto.title,
          description: dto.description,
          assigneeId: dto.assigneeId ?? null,
          dueDate: dto.dueDate ? new Date(dto.dueDate) : null,
          priority: dto.priority ?? 'medium',
          labels: dto.labels ?? [],
          position: nextPosition,
          createdBy,
        })
        .returning();
      return row;
    });

    await this.publish(CARD_CREATED_TOPIC, {
      boardId,
      columnId: created.columnId,
      cardId: created.id,
    });
    return created;
  }

  // Atualiza campos do card (nao move). Nullable: undefined = nao mexe, null =
  // limpa. Trocar de coluna/posicao e responsabilidade do move().
  async update(boardId: string, id: string, dto: UpdateCardDto) {
    const tenantId = this.tenantId;
    const updated = await this.tenantDb.withTenant(tenantId, async (tx) => {
      await this.assertBoard(tx, boardId);
      await this.loadCard(tx, boardId, id);
      if (dto.assigneeId) {
        await this.assertAssignee(tx, dto.assigneeId);
      }

      const [row] = await tx
        .update(cards)
        .set({
          title: dto.title,
          description:
            dto.description === undefined ? undefined : dto.description,
          assigneeId: dto.assigneeId === undefined ? undefined : dto.assigneeId,
          dueDate: this.resolveDueDate(dto.dueDate),
          priority: dto.priority,
          labels: dto.labels,
          updatedAt: new Date(),
        })
        .where(and(eq(cards.id, id), eq(cards.boardId, boardId)))
        .returning();
      return row;
    });

    await this.publish(CARD_UPDATED_TOPIC, {
      boardId,
      columnId: updated.columnId,
      cardId: updated.id,
    });
    return updated;
  }

  // Move o card para uma coluna (a mesma ou outra) na posicao pedida (clamp) e
  // reindexa as colunas afetadas — persiste a ordem. Tudo numa transacao.
  async move(boardId: string, id: string, dto: MoveCardDto) {
    const tenantId = this.tenantId;
    const result = await this.tenantDb.withTenant(tenantId, async (tx) => {
      await this.assertBoard(tx, boardId);
      const card = await this.loadCard(tx, boardId, id);
      await this.assertColumn(tx, boardId, dto.columnId);

      const fromColumnId = card.columnId;
      const toColumnId = dto.columnId;

      // Ordem da coluna destino sem o card movido.
      const targetIds = (
        await tx
          .select({ id: cards.id })
          .from(cards)
          .where(and(eq(cards.columnId, toColumnId), ne(cards.id, id)))
          .orderBy(asc(cards.position))
      ).map((c) => c.id);

      const clamped = Math.max(0, Math.min(dto.position, targetIds.length));
      targetIds.splice(clamped, 0, id);

      // Adota a coluna destino antes de reescrever posicoes.
      if (fromColumnId !== toColumnId) {
        await tx
          .update(cards)
          .set({ columnId: toColumnId, updatedAt: new Date() })
          .where(eq(cards.id, id));
      }
      await this.writeCardPositions(tx, targetIds);

      // Fecha o buraco na coluna de origem.
      if (fromColumnId !== toColumnId) {
        const sourceIds = (
          await tx
            .select({ id: cards.id })
            .from(cards)
            .where(eq(cards.columnId, fromColumnId))
            .orderBy(asc(cards.position))
        ).map((c) => c.id);
        await this.writeCardPositions(tx, sourceIds);
      }

      const moved = await this.loadCard(tx, boardId, id);
      return { moved, fromColumnId, toColumnId, position: clamped };
    });

    const payload: CardMovedEventPayload = {
      boardId,
      cardId: id,
      fromColumnId: result.fromColumnId,
      toColumnId: result.toColumnId,
      position: result.position,
    };
    const envelope = this.outboundContext.buildEventEnvelope(
      CARD_MOVED_TOPIC,
      payload,
    );
    await this.eventBus.publish(CARD_MOVED_TOPIC, envelope);
    await this.realtime.emit(envelope);
    return result.moved;
  }

  async remove(boardId: string, id: string): Promise<void> {
    const tenantId = this.tenantId;
    const columnId = await this.tenantDb.withTenant(tenantId, async (tx) => {
      await this.assertBoard(tx, boardId);
      const card = await this.loadCard(tx, boardId, id);
      await tx.delete(cards).where(eq(cards.id, id));
      // Fecha o buraco na coluna que perdeu o card.
      const remaining = (
        await tx
          .select({ id: cards.id })
          .from(cards)
          .where(eq(cards.columnId, card.columnId))
          .orderBy(asc(cards.position))
      ).map((c) => c.id);
      await this.writeCardPositions(tx, remaining);
      return card.columnId;
    });

    await this.publish(CARD_DELETED_TOPIC, { boardId, columnId, cardId: id });
  }

  private resolveDueDate(
    value: string | null | undefined,
  ): Date | null | undefined {
    if (value === undefined) return undefined;
    if (value === null) return null;
    return new Date(value);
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

  private async assertColumn(
    tx: TenantTx,
    boardId: string,
    columnId: string,
  ): Promise<void> {
    const [column] = await tx
      .select({ id: boardColumns.id })
      .from(boardColumns)
      .where(
        and(eq(boardColumns.id, columnId), eq(boardColumns.boardId, boardId)),
      );
    if (!column) {
      throw new NotFoundException('Coluna nao encontrada neste board');
    }
  }

  // O responsavel precisa ser membro do tenant. A leitura de memberships ja e
  // escopada por RLS (politica de SELECT por tenant), entao um user_id de outro
  // tenant simplesmente nao aparece — nao vaza nem permite atribuir para fora.
  private async assertAssignee(tx: TenantTx, userId: string): Promise<void> {
    const [member] = await tx
      .select({ id: memberships.id })
      .from(memberships)
      .where(eq(memberships.userId, userId));
    if (!member) {
      throw new BadRequestException('Responsavel nao e membro deste workspace');
    }
  }

  private async loadCard(tx: TenantTx, boardId: string, id: string) {
    const [card] = await tx
      .select()
      .from(cards)
      .where(and(eq(cards.id, id), eq(cards.boardId, boardId)));
    if (!card) {
      throw new NotFoundException('Card nao encontrado');
    }
    return card;
  }

  private async nextPosition(tx: TenantTx, columnId: string): Promise<number> {
    const [{ next }] = await tx
      .select({ next: sql<number>`coalesce(max(${cards.position}), -1) + 1` })
      .from(cards)
      .where(eq(cards.columnId, columnId));
    return next;
  }

  // Reescreve position = index para a ordem dada. Uma UPDATE por card.
  private async writeCardPositions(
    tx: TenantTx,
    orderedIds: string[],
  ): Promise<void> {
    for (let index = 0; index < orderedIds.length; index++) {
      await tx
        .update(cards)
        .set({ position: index, updatedAt: new Date() })
        .where(eq(cards.id, orderedIds[index]));
    }
  }

  // Bus duravel + fan-out efemero de realtime, mesmo envelope (ver BoardsService).
  private async publish(
    topic: string,
    payload: CardEventPayload,
  ): Promise<void> {
    const envelope = this.outboundContext.buildEventEnvelope(topic, payload);
    await this.eventBus.publish(topic, envelope);
    await this.realtime.emit(envelope);
  }
}
