import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, asc, eq } from 'drizzle-orm';
import { EVENT_BUS, type EventPublisher } from '../bus/event-bus.interface';
import { OutboundContextService } from '../context/outbound-context.service';
import { TenantContextService } from '../context/tenant-context.service';
import { boardColumns, boards, cards } from '../db/schema';
import { PG_FOREIGN_KEY_VIOLATION, pgErrorCode } from '../db/pg-error';
import { TenantDbService, type TenantTx } from '../db/tenant-db.service';
import type { CreateBoardDto } from './dto/create-board.dto';
import type { UpdateBoardDto } from './dto/update-board.dto';
import { KanbanRealtimeService } from './kanban-realtime.service';
import {
  BOARD_CREATED_TOPIC,
  BOARD_DELETED_TOPIC,
  BOARD_UPDATED_TOPIC,
  type BoardEventPayload,
} from './kanban.events';

// Boards do Kanban (F3-T1). Estrutura organizacional (como projects/folders):
// todo acesso passa por withTenant com o tenantId do contexto ambiente — nunca
// de query/body. RLS e a segunda camada. Eventos publicados APOS o commit.
@Injectable()
export class BoardsService {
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

  async list() {
    const tenantId = this.tenantId;
    return this.tenantDb.withTenant(tenantId, (tx) =>
      tx.select().from(boards).orderBy(asc(boards.createdAt)),
    );
  }

  // Leitura do board inteiro: board + colunas ordenadas + cards ordenados,
  // aninhados (o payload da tela de Kanban). Tres selects numa transacao — sem
  // N+1: os cards vem numa consulta so e sao agrupados por coluna em memoria.
  async findOne(id: string) {
    const tenantId = this.tenantId;
    return this.tenantDb.withTenant(tenantId, async (tx) => {
      const board = await this.loadBoard(tx, id);

      const columns = await tx
        .select()
        .from(boardColumns)
        .where(eq(boardColumns.boardId, id))
        .orderBy(asc(boardColumns.position));

      const boardCards = await tx
        .select()
        .from(cards)
        .where(eq(cards.boardId, id))
        .orderBy(asc(cards.columnId), asc(cards.position));

      const cardsByColumn = new Map<string, (typeof boardCards)[number][]>();
      for (const card of boardCards) {
        const bucket = cardsByColumn.get(card.columnId) ?? [];
        bucket.push(card);
        cardsByColumn.set(card.columnId, bucket);
      }

      return {
        ...board,
        columns: columns.map((column) => ({
          ...column,
          cards: cardsByColumn.get(column.id) ?? [],
        })),
      };
    });
  }

  async create(dto: CreateBoardDto) {
    const tenantId = this.tenantId;
    const created = await this.tenantDb.withTenant(tenantId, async (tx) => {
      try {
        const [row] = await tx
          .insert(boards)
          .values({
            tenantId,
            name: dto.name,
            description: dto.description,
            projectId: dto.projectId ?? null,
          })
          .returning();
        return row;
      } catch (error) {
        if (pgErrorCode(error) === PG_FOREIGN_KEY_VIOLATION) {
          throw new NotFoundException('Projeto nao encontrado');
        }
        throw error;
      }
    });

    await this.publish(BOARD_CREATED_TOPIC, { boardId: created.id });
    return created;
  }

  async update(id: string, dto: UpdateBoardDto) {
    const tenantId = this.tenantId;
    const updated = await this.tenantDb.withTenant(tenantId, async (tx) => {
      try {
        const [row] = await tx
          .update(boards)
          .set({
            name: dto.name,
            description: dto.description,
            projectId: dto.projectId === undefined ? undefined : dto.projectId,
            updatedAt: new Date(),
          })
          .where(and(eq(boards.id, id), eq(boards.tenantId, tenantId)))
          .returning();
        if (!row) {
          throw new NotFoundException('Board nao encontrado');
        }
        return row;
      } catch (error) {
        if (pgErrorCode(error) === PG_FOREIGN_KEY_VIOLATION) {
          throw new NotFoundException('Projeto nao encontrado');
        }
        throw error;
      }
    });

    await this.publish(BOARD_UPDATED_TOPIC, { boardId: updated.id });
    return updated;
  }

  async remove(id: string): Promise<void> {
    const tenantId = this.tenantId;
    await this.tenantDb.withTenant(tenantId, async (tx) => {
      const [deleted] = await tx
        .delete(boards)
        .where(and(eq(boards.id, id), eq(boards.tenantId, tenantId)))
        .returning({ id: boards.id });
      if (!deleted) {
        throw new NotFoundException('Board nao encontrado');
      }
    });

    // Colunas e cards somem por ON DELETE CASCADE. O evento anuncia so o board:
    // um consumidor que precise limpar estado derivado sabe que o board (e tudo
    // sob ele) foi embora.
    await this.publish(BOARD_DELETED_TOPIC, { boardId: id });
  }

  private async loadBoard(tx: TenantTx, id: string) {
    const [board] = await tx.select().from(boards).where(eq(boards.id, id));
    if (!board) {
      throw new NotFoundException('Board nao encontrado');
    }
    return board;
  }

  // Publica no bus duravel (automacoes/idempotencia) E no fan-out efemero de
  // realtime, com o MESMO envelope. Realtime e best-effort: uma falha de Pub/Sub
  // nunca desfaz o commit nem o evento duravel ja publicado.
  private async publish(
    topic: string,
    payload: BoardEventPayload,
  ): Promise<void> {
    const envelope = this.outboundContext.buildEventEnvelope(topic, payload);
    await this.eventBus.publish(topic, envelope);
    await this.realtime.emit(envelope);
  }
}
