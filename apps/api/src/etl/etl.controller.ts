import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Post,
  Query,
} from '@nestjs/common';
import { Role } from '../authz/role';
import { Roles } from '../authz/roles.decorator';
import { TenantContextService } from '../context/tenant-context.service';
import { AdapterRegistry } from './adapter.registry';
import { EnqueueJobDto, QueryMetricsDto } from './dto/enqueue-job.dto';
import { EtlJobsService } from './etl-jobs.service';
import { EtlSchedulerService } from './etl-scheduler.service';
import { MetricsSinkService } from './metrics-sink.service';

// Superficie HTTP do framework de ETL (F2-T2). O tenantId vem SEMPRE do
// TenantContextService (token), nunca de query/body.
//
// O POST so ENFILEIRA (cria o job + publica no bus); quem executa e o
// EtlConsumer no worker — trabalho lento nunca no request.
@Controller('etl')
export class EtlController {
  constructor(
    private readonly scheduler: EtlSchedulerService,
    private readonly jobs: EtlJobsService,
    private readonly metrics: MetricsSinkService,
    private readonly registry: AdapterRegistry,
    private readonly tenantContext: TenantContextService,
  ) {}

  // Fontes disponiveis no registry (descoberta).
  @Get('sources')
  @Roles(Role.USER)
  sources() {
    return this.registry
      .list()
      .map((adapter) => ({ id: adapter.id, name: adapter.displayName }));
  }

  @Post('jobs')
  @Roles(Role.MANAGER)
  async enqueue(@Body() dto: EnqueueJobDto) {
    const adapter = this.registry.get(dto.source);
    if (!adapter) {
      throw new BadRequestException('Fonte de dados desconhecida');
    }
    if (dto.windowEnd.getTime() <= dto.windowStart.getTime()) {
      throw new BadRequestException('Janela invalida (fim <= inicio)');
    }
    // Forma canonica da conta ANTES de gravar o job: e o `accountId` que entra
    // na UNIQUE da janela e na chave de idempotencia dos pontos. Conta invalida
    // vira 400 aqui, em vez de um job que so falha quando o worker pega.
    let accountId = dto.accountId;
    try {
      accountId = adapter.normalizeAccountId?.(dto.accountId) ?? dto.accountId;
    } catch (error) {
      throw new BadRequestException(
        error instanceof Error ? error.message : 'Conta invalida',
      );
    }

    const job = await this.scheduler.enqueueAndPublish(
      this.tenantContext.getTenantId(),
      {
        source: dto.source,
        accountId,
        windowStart: dto.windowStart,
        windowEnd: dto.windowEnd,
        granularity: dto.granularity,
      },
    );
    return { jobId: job.id, status: job.status };
  }

  @Get('jobs')
  @Roles(Role.USER)
  listJobs() {
    return this.jobs.list(this.tenantContext.getTenantId());
  }

  @Get('metrics')
  @Roles(Role.USER)
  queryMetrics(@Query() filter: QueryMetricsDto) {
    return this.metrics.query(this.tenantContext.getTenantId(), filter);
  }
}
