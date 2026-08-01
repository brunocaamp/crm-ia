import { Module } from '@nestjs/common';
import { BusModule } from '../bus/bus.module';
import { DbModule } from '../db/db.module';
import { BoardsController } from './boards.controller';
import { BoardsService } from './boards.service';
import { CardsController } from './cards.controller';
import { CardsService } from './cards.service';
import { ColumnsController } from './columns.controller';
import { ColumnsService } from './columns.service';

// Kanban de gestao de tarefas (F3-T1). Boards, colunas e cards, cada um com sua
// responsabilidade (service+controller). TenantContextService/
// OutboundContextService vem do ContextModule (@Global).
@Module({
  imports: [DbModule, BusModule],
  controllers: [BoardsController, ColumnsController, CardsController],
  providers: [BoardsService, ColumnsService, CardsService],
})
export class KanbanModule {}
