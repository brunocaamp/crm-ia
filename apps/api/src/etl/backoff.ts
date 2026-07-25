// Politica de espera entre tentativas do framework de ETL (F2-T2). Funcao PURA
// com `random` injetavel — o jitter existe para dessincronizar replicas, mas um
// teste precisa ser deterministico. Equivale ao `_retry_delay` de
// services/ai/src/ai/mcp_servers/ratelimit.py (F1-T6), aqui em TS.

export interface BackoffOptions {
  // Valor do header Retry-After (em segundos), quando o provedor manda.
  retryAfterSeconds?: number | null;
  baseMs?: number;
  maxMs?: number;
  random?: () => number;
}

const DEFAULT_BASE_MS = 500;
const DEFAULT_MAX_MS = 8000;

export function backoffDefaults(): { baseMs: number; maxMs: number } {
  const baseMs = Number(process.env.ETL_BACKOFF_BASE_MS ?? DEFAULT_BASE_MS);
  const maxMs = Number(process.env.ETL_BACKOFF_MAX_MS ?? DEFAULT_MAX_MS);
  return {
    baseMs: Number.isFinite(baseMs) && baseMs > 0 ? baseMs : DEFAULT_BASE_MS,
    maxMs: Number.isFinite(maxMs) && maxMs > 0 ? maxMs : DEFAULT_MAX_MS,
  };
}

export function maxRetries(): number {
  const value = Number(process.env.ETL_MAX_RETRIES ?? 3);
  return Number.isFinite(value) && value >= 0 ? value : 3;
}

// Quanto esperar antes da tentativa `attempt` (0-based).
// `Retry-After` do provedor GANHA do exponencial (ele sabe melhor que nos
// quando a janela reabre) — mas ainda respeita o teto, para nao dormir horas.
export function computeBackoffDelay(
  attempt: number,
  options: BackoffOptions = {},
): number {
  const { baseMs = backoffDefaults().baseMs, maxMs = backoffDefaults().maxMs } =
    options;
  const random = options.random ?? Math.random;

  const retryAfter = options.retryAfterSeconds;
  if (typeof retryAfter === 'number' && Number.isFinite(retryAfter)) {
    return Math.min(maxMs, Math.max(0, retryAfter * 1000));
  }

  const exponential = Math.min(maxMs, baseMs * 2 ** attempt);
  // Jitter aditivo de ate 1x base (mesma forma do ratelimit.py). O teto vale
  // para o total: o jitter nunca empurra a espera acima de maxMs.
  return Math.min(maxMs, exponential + random() * baseMs);
}

// Le o header Retry-After. Aceita so a forma numerica (segundos); a forma
// "HTTP-date" cai fora e o chamador usa o exponencial.
export function parseRetryAfterSeconds(
  header: string | string[] | undefined,
): number | null {
  const raw = Array.isArray(header) ? header[0] : header;
  if (!raw) {
    return null;
  }
  const seconds = Number(raw);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : null;
}
