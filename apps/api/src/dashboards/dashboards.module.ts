import { Module } from '@nestjs/common';
import { MetricsModule } from '../metrics/metrics.module';
import { RedisModule } from '../redis/redis.module';
import { DashboardCacheService } from './dashboard-cache.service';
import { DashboardQueryService } from './dashboard-query.service';
import { DashboardsController } from './dashboards.controller';

// API de dashboards (F2-T8): orquestra a camada semantica de metricas
// (F2-T7) em lote + cache. Nao define tabela nem policy nenhuma — reusa
// MetricQueryService/ProjectScopeService do MetricsModule; TenantContextService
// vem do ContextModule (@Global).
@Module({
  imports: [MetricsModule, RedisModule],
  controllers: [DashboardsController],
  providers: [DashboardQueryService, DashboardCacheService],
})
export class DashboardsModule {}
