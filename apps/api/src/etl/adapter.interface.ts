import type { MetricGranularity } from '../db/schema/metrics';
import type { Dimensions } from './dimensions';
import type { EtlHttpClient } from './etl-http.client';

export type { MetricGranularity } from '../db/schema/metrics';

export interface FetchWindow {
  start: Date;
  // Exclusivo: [start, end). Janelas adjacentes nao se sobrepoem.
  end: Date;
  granularity: MetricGranularity;
}

// Um ponto normalizado, como o adapter o entrega. O framework acrescenta
// tenant/fonte/conta — o adapter nao precisa (nem deve) repetir isso.
export interface MetricPointInput {
  metric: string;
  value: number;
  ts: Date;
  dimensions: Dimensions;
}

// Subconjunto do Logger do Nest que o adapter pode usar (sem acoplar a classe).
export interface AdapterLogger {
  log(message: string): void;
  warn(message: string): void;
}

// Tudo que o adapter recebe pronto. Repare no que NAO esta aqui: nenhum acesso
// a banco, nenhuma politica de retry, nenhuma chave de idempotencia. O `http`
// ja embute guarda de rate-limit, backoff+jitter e cache com TTL.
export interface AdapterContext {
  tenantId: string;
  accountId: string;
  window: FetchWindow;
  http: EtlHttpClient;
  logger: AdapterLogger;
}

// O CONTRATO que cada fonte implementa (F2-T2). Uma responsabilidade so:
// buscar a janela e devolver pontos normalizados. Adapter novo = uma classe
// que implementa isto + uma entrada no registry — sem tocar em migration,
// worker, scheduler ou sink.
//
// Erro de negocio deve ser lancado (o runner marca o job como failed com o
// motivo sanitizado); nunca engolir silenciosamente (regra do CLAUDE.md).
export interface SourceAdapter {
  readonly id: string;
  readonly displayName: string;
  fetch(context: AdapterContext): Promise<MetricPointInput[]>;
}
