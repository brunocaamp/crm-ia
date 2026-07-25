import { Module } from '@nestjs/common';
import { DbModule } from '../db/db.module';
import { FoldersController } from './folders.controller';
import { FoldersService } from './folders.service';

// TenantContextService vem do ContextModule (@Global).
@Module({
  imports: [DbModule],
  controllers: [FoldersController],
  providers: [FoldersService],
  // Exportado para o InternalModule (F1-T6: server MCP do CRM reaproveita o
  // service em vez de duplicar query).
  exports: [FoldersService],
})
export class FoldersModule {}
