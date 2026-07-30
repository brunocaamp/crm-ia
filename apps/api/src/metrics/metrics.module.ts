import { Module } from '@nestjs/common';
import { DbModule } from '../db/db.module';
import { MetricQueryService } from './metric-query.service';
import { MetricRequestService } from './metric-request.service';
import { MetricsController } from './metrics.controller';
import { ProjectMetricSourcesController } from './project-metric-sources.controller';
import { ProjectScopeService } from './project-scope.service';

// Camada semantica de metricas (F2-T7). Modulo separado do `etl` de proposito:
// o ETL ESCREVE a serie, esta camada a LE e diz o que ela significa. Uma
// responsabilidade cada (CLAUDE.md), e nenhuma dependencia entre os dois — o
// contrato e a tabela.
//
// TenantContextService vem do ContextModule (@Global).
@Module({
  imports: [DbModule],
  controllers: [MetricsController, ProjectMetricSourcesController],
  providers: [MetricQueryService, MetricRequestService, ProjectScopeService],
  exports: [MetricQueryService, MetricRequestService, ProjectScopeService],
})
export class MetricsModule {}
