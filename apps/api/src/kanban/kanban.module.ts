import { Module } from '@nestjs/common';
import { BusModule } from '../bus/bus.module';
import { DbModule } from '../db/db.module';
import { RedisModule } from '../redis/redis.module';
import { BoardsController } from './boards.controller';
import { BoardsService } from './boards.service';
import { CardsController } from './cards.controller';
import { CardsService } from './cards.service';
import { ColumnsController } from './columns.controller';
import { ColumnsService } from './columns.service';
import { KanbanRealtimeController } from './kanban-realtime.controller';
import { KanbanRealtimeService } from './kanban-realtime.service';

// Kanban de gestao de tarefas (F3-T1) + realtime (F3-T2). Boards, colunas e
// cards, cada um com sua responsabilidade (service+controller). O
// KanbanRealtimeService faz o fan-out efemero por Redis Pub/Sub (RedisModule);
// TenantContextService/OutboundContextService vem do ContextModule (@Global).
@Module({
  imports: [DbModule, BusModule, RedisModule],
  controllers: [
    BoardsController,
    ColumnsController,
    CardsController,
    KanbanRealtimeController,
  ],
  providers: [
    BoardsService,
    ColumnsService,
    CardsService,
    KanbanRealtimeService,
  ],
  // Exportados para a acao `create_task` das automacoes (F3-T6) criar card
  // pelo MESMO caminho da API — com posicao contigua, validacao de coluna e o
  // evento que alimenta o realtime. Escrever na tabela direto divergiria.
  exports: [ColumnsService, CardsService],
})
export class KanbanModule {}
