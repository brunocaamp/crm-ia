import { Injectable } from '@nestjs/common';
import { and, asc, desc, eq, gte, lt, sql } from 'drizzle-orm';
import { metricPoints } from '../db/schema';
import type { MetricGranularity } from '../db/schema/metrics';
import { TenantDbService } from '../db/tenant-db.service';
import type { MetricPointInput } from './adapter.interface';
import { dimensionsHash } from './dimensions';

// Lotes de insert: o Postgres tem teto de 65535 parametros por statement e
// cada ponto usa ~9 colunas.
const BATCH_SIZE = 500;

// Limites do que vem de fonte externa. Conteudo de API externa e DADO NAO
// CONFIAVEL (CLAUDE.md): sem teto, um provedor (ou uma resposta adulterada)
// enche a hypertable e o indice GIN com chaves gigantes. O limite mora no
// NUCLEO, nao em cada adapter — adapter novo herda a protecao de graca.
const MAX_METRIC_NAME = 128;
const MAX_DIMENSION_KEYS = 20;
const MAX_DIMENSION_VALUE = 256;

// Erro de validacao do ponto. Sobe como falha do job (motivo sanitizado), nunca
// e engolido silenciosamente.
export class InvalidMetricPointError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidMetricPointError';
  }
}

function assertIngestable(point: {
  metric: string;
  value: number;
  dimensions: Record<string, string | number>;
}): void {
  if (!point.metric || point.metric.length > MAX_METRIC_NAME) {
    throw new InvalidMetricPointError(
      `nome de metrica invalido (max ${MAX_METRIC_NAME} chars)`,
    );
  }
  if (!Number.isFinite(point.value)) {
    // NaN/Infinity passam pelo tipo `number` mas quebram agregacao depois.
    throw new InvalidMetricPointError('valor de metrica nao e finito');
  }
  const keys = Object.keys(point.dimensions);
  if (keys.length > MAX_DIMENSION_KEYS) {
    throw new InvalidMetricPointError(
      `dimensoes demais (max ${MAX_DIMENSION_KEYS})`,
    );
  }
  for (const key of keys) {
    if (String(point.dimensions[key]).length > MAX_DIMENSION_VALUE) {
      throw new InvalidMetricPointError(
        `valor de dimensao ${key} excede ${MAX_DIMENSION_VALUE} chars`,
      );
    }
  }
}

export interface SinkTarget {
  source: string;
  accountId: string;
  granularity: MetricGranularity;
}

export interface MetricQuery {
  source?: string;
  metric?: string;
  from?: Date;
  to?: Date;
  limit?: number;
}

export type MetricPointRow = typeof metricPoints.$inferSelect;

// Escrita e leitura da serie de metricas (F2-T2). Igual ao resto do framework:
// `tenantId` explicito (roda no worker) e todo acesso por `withTenant`.
@Injectable()
export class MetricsSinkService {
  constructor(private readonly tenantDb: TenantDbService) {}

  // AQUI acontece a idempotencia da ingestao: o ON CONFLICT cai no indice
  // metric_points_idem_uq (tenant, fonte, conta, metrica, granularidade,
  // dimensoes, instante). Reprocessar a mesma janela ATUALIZA o valor — nunca
  // cria linha nova. Reprocessar e, portanto, seguro e barato.
  async upsert(
    tenantId: string,
    target: SinkTarget,
    points: MetricPointInput[],
  ): Promise<number> {
    if (points.length === 0) {
      return 0;
    }

    const rows = points.map((point) => {
      assertIngestable(point);
      return {
        tenantId,
        source: target.source,
        accountId: target.accountId,
        metric: point.metric,
        value: point.value,
        granularity: target.granularity,
        ts: point.ts,
        dimensions: point.dimensions,
        dimensionsHash: dimensionsHash(point.dimensions),
      };
    });

    await this.tenantDb.withTenant(tenantId, async (tx) => {
      for (let i = 0; i < rows.length; i += BATCH_SIZE) {
        await tx
          .insert(metricPoints)
          .values(rows.slice(i, i + BATCH_SIZE))
          .onConflictDoUpdate({
            target: [
              metricPoints.tenantId,
              metricPoints.source,
              metricPoints.accountId,
              metricPoints.metric,
              metricPoints.granularity,
              metricPoints.dimensionsHash,
              metricPoints.ts,
            ],
            set: {
              value: sql`excluded.value`,
              dimensions: sql`excluded.dimensions`,
              ingestedAt: new Date(),
            },
          });
      }
    });

    return rows.length;
  }

  // Leitura MINIMA (prova a ingestao e o isolamento). A API rica de dashboards
  // — agregacao, group by dimensao, continuous aggregates — e card seguinte.
  //
  // O WHERE de tenant aqui e defesa em profundidade, NAO o isolamento: a camada
  // dura e a policy RLS. Justamente por isso o teste de isolamento nao pode
  // passar por este metodo (o WHERE faria o assert negativo passar mesmo com a
  // policy ausente) — ele consulta a hypertable crua sob `withTenant`.
  async query(
    tenantId: string,
    filter: MetricQuery,
  ): Promise<MetricPointRow[]> {
    const conditions = [eq(metricPoints.tenantId, tenantId)];
    if (filter.source) {
      conditions.push(eq(metricPoints.source, filter.source));
    }
    if (filter.metric) {
      conditions.push(eq(metricPoints.metric, filter.metric));
    }
    if (filter.from) {
      conditions.push(gte(metricPoints.ts, filter.from));
    }
    if (filter.to) {
      conditions.push(lt(metricPoints.ts, filter.to));
    }

    return this.tenantDb.withTenant(tenantId, (tx) =>
      tx
        .select()
        .from(metricPoints)
        .where(and(...conditions))
        .orderBy(desc(metricPoints.ts), asc(metricPoints.metric))
        .limit(Math.min(Math.max(filter.limit ?? 100, 1), 1000)),
    );
  }
}
