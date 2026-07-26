// Leitura do tempo de espera declarado por APIs do Google (F2-T4, movido para ca
// na F2-T6). Modulo PURO: so numero entra e sai.
//
// Nasceu no adapter do Google Ads, mas nao e do Ads: `retryDelay` e o campo do
// `google.rpc.RetryInfo`, que TODA API do Google usa nos erros de cota — o
// Search Console inclusive. Deixar o parser dentro de `google-ads/` obrigaria o
// GSC a importar do adapter de midia paga, acoplando duas fontes que so tem em
// comum o provedor.

// Duration do proto3 JSON: "30s", "1.500s". Tambem aceita numero puro, por via
// das duvidas.
function durationToSeconds(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? raw : null;
  }
  if (typeof raw !== 'string') {
    return null;
  }
  const match = /^(\d+(?:\.\d+)?)s$/.exec(raw.trim());
  if (!match) {
    return null;
  }
  const seconds = Number(match[1]);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
}

// Procura recursivamente o maior `retryDelay` do corpo de erro. Busca por chave
// em vez de caminho fixo de proposito: o Google aninha isso fundo
// (`error.details[].errors[].details.quotaErrorDetails.retryDelay` no Ads,
// `error.details[]` com `@type` RetryInfo nas demais) e o caminho muda com a
// API e com a versao — a chave, nao.
//
// 🔒 Devolve so um numero. O corpo cru (que pode carregar id de conta e mensagem
// do provedor) nunca sai daqui — mesma regra do `isMetaRateLimitError`.
export function parseGoogleRetryDelaySeconds(payload: unknown): number | null {
  if (Array.isArray(payload)) {
    const found = payload
      .map((item) => parseGoogleRetryDelaySeconds(item))
      .filter((value): value is number => value !== null);
    return found.length > 0 ? Math.max(...found) : null;
  }
  if (typeof payload !== 'object' || payload === null) {
    return null;
  }
  const found: number[] = [];
  for (const [key, value] of Object.entries(payload)) {
    if (key === 'retryDelay') {
      const seconds = durationToSeconds(value);
      if (seconds !== null) {
        found.push(seconds);
      }
      continue;
    }
    const nested = parseGoogleRetryDelaySeconds(value);
    if (nested !== null) {
      found.push(nested);
    }
  }
  return found.length > 0 ? Math.max(...found) : null;
}
