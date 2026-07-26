import type { MetricGranularity } from '../db/schema/metrics';
import type { AdapterCredentials } from './adapter-credentials.service';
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
  // Token da fonte, ja decriptado do cofre (F2-T1) e JA ESCOPADO ao tenant
  // deste job — o adapter nao passa tenantId, logo nao alcanca outro tenant.
  credentials: AdapterCredentials;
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

  // Opcional: forma CANONICA do accountId desta fonte (F2-T3). Sem isso, uma
  // mesma conta escrita de duas formas (o Meta aceita "123" e "act_123") viraria
  // duas series identicas na hypertable e dois jobs para a mesma janela — o
  // `accountId` entra tanto na UNIQUE de idempotencia quanto na de janela.
  // Deve lancar se a forma for invalida: o controller transforma isso em 400,
  // em vez de deixar o job falhar so quando o worker pegar.
  normalizeAccountId?(raw: string): string;
}
