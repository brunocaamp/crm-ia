import { Module } from '@nestjs/common';
import { BusModule } from '../bus/bus.module';
import { DbModule } from '../db/db.module';
import { ProjectsController } from './projects.controller';
import { ProjectsService } from './projects.service';

// TenantContextService/OutboundContextService vem do ContextModule (@Global).
@Module({
  imports: [DbModule, BusModule],
  controllers: [ProjectsController],
  providers: [ProjectsService],
  // Exportado para o InternalModule (F1-T6: server MCP do CRM reaproveita o
  // service em vez de duplicar query).
  exports: [ProjectsService],
})
export class ProjectsModule {}
