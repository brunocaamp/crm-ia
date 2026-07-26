import { HttpModule } from '@nestjs/axios';
import { Module } from '@nestjs/common';
import { BusModule } from '../bus/bus.module';
import { DataSourcesModule } from '../data-sources/data-sources.module';
import { DbModule } from '../db/db.module';
import { RedisModule } from '../redis/redis.module';
import { AdapterCredentialsService } from './adapter-credentials.service';
import { AdapterRegistry } from './adapter.registry';
import { FakeSourceAdapter } from './adapters/fake.adapter';
import { GoogleAdsSourceAdapter } from './adapters/google-ads/google-ads.adapter';
import { GscSourceAdapter } from './adapters/gsc/gsc.adapter';
import { InstagramSourceAdapter } from './adapters/instagram/instagram.adapter';
import { MetaAdsSourceAdapter } from './adapters/meta-ads/meta-ads.adapter';
import { EtlCacheService } from './etl-cache.service';
import { EtlConsumer } from './etl.consumer';
import { EtlController } from './etl.controller';
import { EtlHttpClient } from './etl-http.client';
import { EtlJobsService } from './etl-jobs.service';
import { EtlRunnerService } from './etl-runner.service';
import { EtlSchedulerService } from './etl-scheduler.service';
import { MetricsSinkService } from './metrics-sink.service';
import { OperationBudgetService } from './operation-budget.service';
import { RateLimitGuard } from './rate-limit.guard';

// Framework de ETL + serie de metricas no Timescale (F2-T2) + adapters reais
// (F2-T3). TenantContextService vem do ContextModule (@Global). HttpModule
// proprio com timeout folgado: relatorios de plataforma de midia sao lentos.
//
// DataSourcesModule entra por causa do cofre de credenciais (F2-T1): os
// adapters reais precisam do token do tenant. A dependencia e de mao unica —
// data-sources nao conhece etl, entao nao ha ciclo.
@Module({
  imports: [
    DbModule,
    BusModule,
    RedisModule,
    DataSourcesModule,
    HttpModule.register({ timeout: 15000 }),
  ],
  controllers: [EtlController],
  providers: [
    FakeSourceAdapter,
    MetaAdsSourceAdapter,
    GoogleAdsSourceAdapter,
    InstagramSourceAdapter,
    GscSourceAdapter,
    AdapterCredentialsService,
    AdapterRegistry,
    RateLimitGuard,
    OperationBudgetService,
    EtlCacheService,
    EtlHttpClient,
    EtlJobsService,
    MetricsSinkService,
    EtlRunnerService,
    EtlSchedulerService,
    EtlConsumer,
  ],
  exports: [EtlSchedulerService, EtlRunnerService, MetricsSinkService],
})
export class EtlModule {}
