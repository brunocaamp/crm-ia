import { HttpModule } from '@nestjs/axios';
import { Module } from '@nestjs/common';
import { BusModule } from '../bus/bus.module';
import { DbModule } from '../db/db.module';
import { RedisModule } from '../redis/redis.module';
import { AdapterRegistry } from './adapter.registry';
import { FakeSourceAdapter } from './adapters/fake.adapter';
import { EtlCacheService } from './etl-cache.service';
import { EtlConsumer } from './etl.consumer';
import { EtlController } from './etl.controller';
import { EtlHttpClient } from './etl-http.client';
import { EtlJobsService } from './etl-jobs.service';
import { EtlRunnerService } from './etl-runner.service';
import { EtlSchedulerService } from './etl-scheduler.service';
import { MetricsSinkService } from './metrics-sink.service';
import { RateLimitGuard } from './rate-limit.guard';

// Framework de ETL + serie de metricas no Timescale (F2-T2).
// TenantContextService vem do ContextModule (@Global). HttpModule proprio com
// timeout folgado: relatorios de plataforma de midia sao lentos.
@Module({
  imports: [
    DbModule,
    BusModule,
    RedisModule,
    HttpModule.register({ timeout: 15000 }),
  ],
  controllers: [EtlController],
  providers: [
    FakeSourceAdapter,
    AdapterRegistry,
    RateLimitGuard,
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
