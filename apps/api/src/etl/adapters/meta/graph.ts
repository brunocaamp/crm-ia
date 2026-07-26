// Peças comuns da familia Meta (F2-T5). Nasceu quando o segundo adapter do
// Graph — o Instagram organico — precisou do mesmo tratamento de rate-limit e da
// mesma base de URL do Meta Ads (F2-T3). Deixar isso dentro do adapter de Ads
// obrigaria o organico a importar do pago, acoplando duas fontes que so tem em
// comum o provedor.
//
// Modulo PURO: sem rede, sem credencial e SEM erro proprio — quem converte
// `null` em excecao e cada adapter, com o nome de erro que o `sanitizeReason` do
// runner reconhece.

const DEFAULT_GRAPH_BASE_URL = 'https://graph.facebook.com/v21.0';

// Meta Ads e Instagram falam com o MESMO host: uma env so (e um servidor falso
// so, nos testes) atende os dois.
export function metaGraphBaseUrl(): string {
  return process.env.META_GRAPH_BASE_URL ?? DEFAULT_GRAPH_BASE_URL;
}

// Codigos com que o Meta responde "voce estourou a cota" — em HTTP 400/403, nao
// 429. Sem reconhece-los, o EtlHttpClient trataria espera como falha definitiva
// e o job morreria por impaciencia.
//   4     limite do app        17    limite do usuario
//   32    limite da pagina     613   limite custom (Marketing API)
//   80000..80014               limites por Business Use Case (inclui Insights
//                              de anuncios E de Instagram)
const RATE_LIMIT_CODES = new Set([4, 17, 32, 613]);
const BUC_CODE_MIN = 80000;
const BUC_CODE_MAX = 80014;

// Le SO o codigo numerico do erro — o corpo cru nunca sai daqui (pode trazer
// token na mensagem de auth do provedor).
export function isMetaRateLimitError(payload: unknown): boolean {
  if (typeof payload !== 'object' || payload === null) {
    return false;
  }
  const error = (payload as { error?: unknown }).error;
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const code = (error as { code?: unknown }).code;
  if (typeof code !== 'number') {
    return false;
  }
  return (
    RATE_LIMIT_CODES.has(code) || (code >= BUC_CODE_MIN && code <= BUC_CODE_MAX)
  );
}

export interface MetaDayRange {
  since: string;
  until: string;
}

// [start, end) da janela do framework -> intervalo de DIAS do Meta, que e
// INCLUSIVO nos dois lados. `null` = janela vazia (o chamador decide o erro).
export function toDayRange(window: {
  start: Date;
  end: Date;
}): MetaDayRange | null {
  const lastMs = window.end.getTime() - 1;
  if (lastMs < window.start.getTime()) {
    return null;
  }
  return {
    since: window.start.toISOString().slice(0, 10),
    until: new Date(lastMs).toISOString().slice(0, 10),
  };
}
