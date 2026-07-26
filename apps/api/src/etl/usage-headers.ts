// Leitura dos headers de USO que os provedores devolvem (F2-T2). Isto e o que
// permite a guarda de rate-limit PAUSAR PROATIVAMENTE — antes de tomar 429 — em
// vez de so reagir ao erro.
//
// Duas familias:
//  - Meta Graph: `x-app-usage` / `x-ad-account-usage` / `x-business-use-case-usage`,
//    JSON com percentuais 0..100 (call_count, total_time, total_cputime). Em
//    F1-T6 (services/ai) esses headers eram SO logados; aqui eles atuam.
//  - Generico (padrao de facto): `ratelimit-limit`/`ratelimit-remaining` e as
//    variantes `x-ratelimit-*`.
//
// Header ausente, vazio ou malformado => `null` (nunca bloqueia por telemetria
// ruim; o backoff reativo continua sendo a rede de seguranca).

export type HeaderBag = Record<string, string | string[] | undefined>;

const META_USAGE_HEADERS = [
  'x-app-usage',
  'x-ad-account-usage',
  'x-business-use-case-usage',
  // Header especifico do endpoint de Insights (F2-T3). Traz `acc_id_util_pct`
  // e `app_id_util_pct`, que a allowlist de percentual abaixo ja reconhece.
  'x-fb-ads-insights-throttle',
];

const LIMIT_HEADERS = ['ratelimit-limit', 'x-ratelimit-limit'];
const REMAINING_HEADERS = ['ratelimit-remaining', 'x-ratelimit-remaining'];

function headerValue(headers: HeaderBag, name: string): string | undefined {
  // Header name e case-insensitive; axios ja normaliza para minusculas, mas
  // nao custa aceitar as duas formas.
  const raw = headers[name] ?? headers[name.toUpperCase()];
  return Array.isArray(raw) ? raw[0] : raw;
}

// Chaves que o Meta expressa em PERCENTUAL (0..100). Allowlist obrigatoria: os
// mesmos payloads trazem campos em SEGUNDOS (`reset_time_duration`,
// `estimated_time_to_regain_access`). Tratar "todo numero como percentual"
// faria um `reset_time_duration: 300` virar "300% consumido" e pausar um tenant
// saudavel — o oposto do contrato deste arquivo.
const PERCENT_KEYS = new Set([
  'call_count',
  'total_time',
  'total_cputime',
  'acc_id_util_pct',
]);

function isPercentKey(key: string): boolean {
  return PERCENT_KEYS.has(key) || key.endsWith('_util_pct');
}

// A OUTRA metade do payload de uso: quanto tempo falta para o bloqueio sair.
// `parseUsageRatio` ignora esta chave de proposito (nao e percentual);
// `parseRegainAccessSeconds` e quem a le.
const REGAIN_ACCESS_KEY = 'estimated_time_to_regain_access';

// Maior percentual dentro de um objeto de uso do Meta. O payload pode ser
// {call_count, total_time, total_cputime} ou, no caso do business-use-case, um
// mapa de id -> array desses objetos. Varre recursivamente, mas so considera as
// chaves da allowlist.
function maxPercent(value: unknown): number | null {
  if (Array.isArray(value)) {
    const found = value
      .map((item) => maxPercent(item))
      .filter((n): n is number => n !== null);
    return found.length > 0 ? Math.max(...found) : null;
  }
  if (typeof value === 'object' && value !== null) {
    const found: number[] = [];
    for (const [key, inner] of Object.entries(value)) {
      if (typeof inner === 'number') {
        if (isPercentKey(key) && Number.isFinite(inner)) {
          found.push(inner);
        }
        continue;
      }
      // Aninhado (mapa de id -> array): desce sem exigir a chave.
      const nested = maxPercent(inner);
      if (nested !== null) {
        found.push(nested);
      }
    }
    return found.length > 0 ? Math.max(...found) : null;
  }
  return null;
}

// Fracao 0..1 do orcamento de rate-limit ja consumido, ou null se o provedor
// nao informou nada utilizavel. 1 = estourado.
export function parseUsageRatio(
  headers: HeaderBag,
  onMalformed?: (header: string) => void,
): number | null {
  const ratios: number[] = [];

  for (const name of META_USAGE_HEADERS) {
    const raw = headerValue(headers, name);
    if (!raw) {
      continue;
    }
    try {
      const percent = maxPercent(JSON.parse(raw));
      if (percent !== null) {
        ratios.push(percent / 100);
      }
    } catch {
      // JSON podre: e telemetria, segue o jogo — mas deixa rastro de que a
      // guarda proativa ficou sem sinal desta familia de header.
      onMalformed?.(name);
      continue;
    }
  }

  const limitRaw = LIMIT_HEADERS.map((n) => headerValue(headers, n)).find(
    (v) => v !== undefined,
  );
  const remainingRaw = REMAINING_HEADERS.map((n) =>
    headerValue(headers, n),
  ).find((v) => v !== undefined);
  if (limitRaw !== undefined && remainingRaw !== undefined) {
    const limit = Number(limitRaw);
    const remaining = Number(remainingRaw);
    if (Number.isFinite(limit) && Number.isFinite(remaining) && limit > 0) {
      ratios.push(1 - Math.max(0, remaining) / limit);
    }
  }

  if (ratios.length === 0) {
    return null;
  }
  // Pior caso entre as familias: pausar cedo demais custa latencia; pausar
  // tarde custa um bloqueio do provedor.
  return Math.min(1, Math.max(...ratios));
}

// Maior `estimated_time_to_regain_access` dentro de um payload de uso. Varre
// recursivamente (o business-use-case e um mapa id -> array de objetos).
function maxRegain(value: unknown): number | null {
  if (Array.isArray(value)) {
    const found = value
      .map((item) => maxRegain(item))
      .filter((n): n is number => n !== null);
    return found.length > 0 ? Math.max(...found) : null;
  }
  if (typeof value === 'object' && value !== null) {
    const found: number[] = [];
    for (const [key, inner] of Object.entries(value)) {
      if (typeof inner === 'number') {
        if (key === REGAIN_ACCESS_KEY && Number.isFinite(inner) && inner > 0) {
          found.push(inner);
        }
        continue;
      }
      const nested = maxRegain(inner);
      if (nested !== null) {
        found.push(nested);
      }
    }
    return found.length > 0 ? Math.max(...found) : null;
  }
  return null;
}

// Segundos ate o provedor devolver o acesso, quando ele DECLARA um bloqueio
// (F2-T3). Diferente do percentual: `parseUsageRatio` diz "estou chegando
// perto"; isto diz "voce ja bateu, volte em X". O Meta so manda quando bloqueia
// de fato, entao a ausencia (null) e o caso normal.
//
// ⚠️ SUPOSICAO DOCUMENTADA: o Meta documenta `estimated_time_to_regain_access`
// do Business Use Case em MINUTOS, e e assim que convertemos. Nao ha credencial
// real neste ambiente para confirmar empiricamente; se um dia se provar
// segundos, a pausa fica 60x maior que o necessario (o teto do guard limita o
// estrago) e a correcao e uma linha aqui.
export function parseRegainAccessSeconds(headers: HeaderBag): number | null {
  const minutes: number[] = [];

  for (const name of META_USAGE_HEADERS) {
    const raw = headerValue(headers, name);
    if (!raw) {
      continue;
    }
    try {
      const found = maxRegain(JSON.parse(raw));
      if (found !== null) {
        minutes.push(found);
      }
    } catch {
      // JSON podre ja e reportado por parseUsageRatio (mesmo header, mesma
      // chamada). Aqui so nao ha sinal de bloqueio a extrair.
      continue;
    }
  }

  return minutes.length > 0 ? Math.max(...minutes) * 60 : null;
}
