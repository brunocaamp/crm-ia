import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { EventEnvelope } from '@crm-ia/shared';
import { EVENT_BUS, type EventPublisher } from '../bus/event-bus.interface';
import { AdapterCredentialsService } from './adapter-credentials.service';
import { AdapterRegistry } from './adapter.registry';
import { EtlHttpClient, EtlHttpError } from './etl-http.client';
import { EtlJobsService } from './etl-jobs.service';
import { MetricsSinkService } from './metrics-sink.service';

// Contrato definido no PUBLISHER (mesma direcao de ETL_JOB_REQUESTED_TOPIC):
// "novos dados desta fonte chegaram, reavalie". E o gatilho por evento que a
// allowlist da F3-T3 declarou e que a F3-T5 consome nas automacoes.
export const METRICS_INGESTED_TOPIC = 'metrics.ingested';

export interface MetricsIngestedPayload {
  jobId: string;
  source: string;
  accountId: string;
  pointsIngested: number;
}

const DEFAULT_MAX_ATTEMPTS = 5;

function maxAttempts(): number {
  const value = Number(process.env.ETL_MAX_JOB_ATTEMPTS ?? '');
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_MAX_ATTEMPTS;
}

export type RunOutcome =
  | { status: 'succeeded'; pointsIngested: number }
  | { status: 'gone' }
  | { status: 'failed'; reason: string };

// 🔒 Erro de fonte externa nunca ecoa cru (pode conter token/PII). Erro nosso
// vira mensagem generica — o stack completo fica no log, nao na coluna que a
// API devolve.
function sanitizeReason(error: unknown): string {
  if (error instanceof EtlHttpError) {
    return error.message;
  }
  if (
    error instanceof Error &&
    (error.name === 'AdapterNotFoundError' ||
      error.name === 'InvalidMetricPointError' ||
      error.name === 'MissingCredentialError' ||
      error.name === 'MetaAdsAdapterError' ||
      error.name === 'GoogleAdsAdapterError' ||
      error.name === 'InstagramAdapterError' ||
      error.name === 'GscAdapterError')
  ) {
    // Mensagens nossas, sem conteudo de terceiro — seguras de expor.
    return error.message;
  }
  return 'falha inesperada na ingestao';
}

// Executa UM job de ETL (F2-T2). Roda no worker, fora do request — regra
// inviolavel nº1 do CLAUDE.md.
@Injectable()
export class EtlRunnerService {
  private readonly logger = new Logger(EtlRunnerService.name);

  constructor(
    private readonly jobs: EtlJobsService,
    private readonly registry: AdapterRegistry,
    private readonly sink: MetricsSinkService,
    private readonly http: EtlHttpClient,
    private readonly credentials: AdapterCredentialsService,
    @Inject(EVENT_BUS) private readonly eventBus: EventPublisher,
  ) {}

  async run(tenantId: string, jobId: string): Promise<RunOutcome> {
    const job = await this.jobs.markRunning(tenantId, jobId);
    if (!job) {
      // Removido entre publicar o evento e o worker pegar: nada a fazer.
      return { status: 'gone' };
    }

    // Corte de poison message: sem isto, um job que falha sempre voltaria
    // eternamente pelo redelivery do bus (XAUTOCLAIM) e travaria o grupo.
    if (job.attempts > maxAttempts()) {
      const reason = `desistindo apos ${job.attempts - 1} tentativas`;
      await this.jobs.markFailed(tenantId, jobId, reason);
      this.logger.error(`job ${jobId} (tenant ${tenantId}): ${reason}`);
      return { status: 'failed', reason };
    }

    try {
      const adapter = this.registry.get(job.source);
      if (!adapter) {
        const error = new Error(`fonte desconhecida: ${job.source}`);
        error.name = 'AdapterNotFoundError';
        throw error;
      }

      const points = await adapter.fetch({
        tenantId,
        accountId: job.accountId,
        window: {
          start: job.windowStart,
          end: job.windowEnd,
          granularity: job.granularity,
        },
        http: this.http,
        // Fechado sobre o tenant DESTE job: o adapter recebe um resolver que so
        // sabe pedir o token deste tenant. Nao ha argumento de tenant para ele
        // errar (ou forjar) — o isolamento e estrutural.
        credentials: this.credentials.forTenant(tenantId),
        logger: this.logger,
      });

      const ingested = await this.sink.upsert(
        tenantId,
        {
          source: job.source,
          accountId: job.accountId,
          granularity: job.granularity,
        },
        points,
      );

      await this.jobs.markSucceeded(tenantId, jobId, ingested);
      this.logger.log(
        `job ${jobId} (tenant ${tenantId}): ${ingested} pontos de ${job.source}`,
      );
      // Anuncia a rodada DEPOIS de gravar (mesma ordem "evento apos o commit"
      // dos servicos de negocio): quem reagir ja encontra os pontos no banco.
      // Falha ao publicar nao invalida a ingestao — o job continua succeeded.
      await this.announceIngestion(tenantId, {
        jobId,
        source: job.source,
        accountId: job.accountId,
        pointsIngested: ingested,
      });
      return { status: 'succeeded', pointsIngested: ingested };
    } catch (error) {
      const reason = sanitizeReason(error);
      await this.jobs.markFailed(tenantId, jobId, reason);
      // Loga so o TIPO do erro alem do motivo ja sanitizado. `String(error)` de
      // um erro de axios/pg carrega a URL ou a query inteira — e o Meta Graph
      // poe `access_token=` na query string. Mesmo cuidado do EtlHttpClient.
      const kind = error instanceof Error ? error.name : typeof error;
      this.logger.warn(
        `job ${jobId} (tenant ${tenantId}) falhou: ${reason} [${kind}]`,
      );
      // Relanca: o consumer nao da ACK e o bus redelivra (XAUTOCLAIM). O corte
      // por `attempts` acima e o que impede o loop eterno.
      throw error;
    }
  }

  private async announceIngestion(
    tenantId: string,
    payload: MetricsIngestedPayload,
  ): Promise<void> {
    const envelope: EventEnvelope<MetricsIngestedPayload> = {
      eventId: randomUUID(),
      type: METRICS_INGESTED_TOPIC,
      tenantId,
      occurredAt: new Date().toISOString(),
      payload,
    };
    try {
      await this.eventBus.publish(METRICS_INGESTED_TOPIC, envelope);
    } catch (error) {
      const kind = error instanceof Error ? error.name : typeof error;
      this.logger.warn(
        `job ${payload.jobId}: ingestao gravada, mas o anuncio falhou [${kind}]`,
      );
    }
  }
}
