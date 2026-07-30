import { Module } from '@nestjs/common';
import { FoldersModule } from '../folders/folders.module';
import { MetricsModule } from '../metrics/metrics.module';
import { ProjectsModule } from '../projects/projects.module';
import { InternalCrmController } from './internal-crm.controller';
import { InternalMetricsController } from './internal-metrics.controller';
import { InternalServiceGuard } from './internal-service.guard';

// Superficie server-to-server consumida pelos servers MCP de 1a parte de
// services/ai: CRM (F1-T6) e metricas (F2-T10). So leitura, em ambos.
@Module({
  imports: [ProjectsModule, FoldersModule, MetricsModule],
  controllers: [InternalCrmController, InternalMetricsController],
  providers: [InternalServiceGuard],
})
export class InternalModule {}
