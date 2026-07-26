import type { MetricPointInput } from '../../adapter.interface';
import type { Dimensions } from '../../dimensions';

// Parsing e normalizacao do Instagram Graph API (F2-T5). Modulo PURO, pela mesma
// razao dos normalizers de Meta Ads e Google Ads: e a parte densa em regra de
// leitura, e regra densa pede teste sem rede/banco/credencial.
//
// ⚠️ Tudo aqui e DADO NAO CONFIAVEL (CLAUDE.md). Nada do payload vira nome de
// metrica, chave de dimensao ou caminho de URL: as chaves sao nossas, e do
// provedor so entram VALORES (ids e numeros).
//
// O que torna o IG diferente das duas fontes anteriores: ele mistura TRES
// formatos de resposta, e cada um vira um tipo de ponto distinto.
//   1. serie temporal   -> `values: [{value, end_time}]`   (1 ponto por dia)
//   2. agregado do periodo -> `total_value: {value}`       (1 numero por janela)
//   3. lifetime do post -> `insights.data[].values[0]`     (total desde a publicacao)

export type InstagramLevel = 'account' | 'media';

export const INSTAGRAM_LEVELS: readonly InstagramLevel[] = [
  'account',
  'media',
] as const;

export function isInstagramLevel(value: string): value is InstagramLevel {
  return (INSTAGRAM_LEVELS as readonly string[]).includes(value);
}

interface InsightValue {
  value?: unknown;
  end_time?: unknown;
}

// Uma entrada de `data` do endpoint de insights. Qual campo vem preenchido
// (`values` ou `total_value`) depende do `metric_type` pedido.
export interface InstagramInsightEntry {
  name?: unknown;
  period?: unknown;
  values?: unknown;
  total_value?: unknown;
  [field: string]: unknown;
}

export interface InstagramInsightsResponse {
  data?: unknown;
}

export interface InstagramMediaNode {
  id?: unknown;
  timestamp?: unknown;
  insights?: { data?: unknown } | null;
  [field: string]: unknown;
}

export interface InstagramMediaResponse {
  data?: unknown;
  paging?: {
    cursors?: { after?: unknown };
    // A EXISTENCIA de `next` e o sinal confiavel de "tem mais pagina". A URL em
    // si nunca e seguida (mesma regra de SSRF do adapter Meta Ads).
    next?: unknown;
  };
}

// Renomes DELIBERADOS — as unicas duas fugas da convencao "nome do provedor ==
// nome que gravamos" (F2-T3), porque aqui o nome do provedor engana:
//
//   `follower_count` (insight, period=day) NAO e o total de seguidores: e
//   quantos seguidores NOVOS a conta ganhou naquele dia. Gravar isso numa coluna
//   chamada `follower_count`, ao lado de um `followers_count` que E o total,
//   seria um erro de leitura esperando para acontecer no dashboard.
const METRIC_RENAMES: Record<string, string> = {
  follower_count: 'followers_gained',
};

// Total de seguidores AGORA, lido do no do usuario (`fields=followers_count`) —
// nao e insight, e gauge. Ver a guarda de janela recente no adapter.
export const FOLLOWERS_TOTAL_METRIC = 'followers';

const DAY_MS = 24 * 3600 * 1000;

// ISO8601 com offset explicito, que e como o Graph devolve: "+0000", "-0700".
const END_TIME =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})$/;

function toNumber(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? raw : null;
  }
  if (typeof raw !== 'string' || raw.trim() === '') {
    return null;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

function toIdString(raw: unknown): string | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return String(raw);
  }
  return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : null;
}

// `end_time` marca o FIM da janela de 24h, nao o dia. O valor com
// `end_time = 2026-06-03T07:00:00+0000` (meia-noite do Pacifico expressa em UTC)
// e o do dia 2026-06-02 — errar isto desloca a serie INTEIRA em um dia,
// silenciosamente, e so aparece comparando com a UI do Instagram.
//
// Regra: le o RELOGIO DE PAREDE da string (sem converter fuso), volta 24h e
// arredonda para o dia; o resultado e gravado como meia-noite UTC, mesma
// convencao do Meta Ads e do Google Ads. Isso acerta as duas formas que o Graph
// usa: `2026-06-03T00:00:00-0700` (meia-noite local com o offset da conta) e
// `2026-06-03T07:00:00+0000` (a mesma meia-noite, ja normalizada para UTC —
// 07:00 continua caindo no dia certo depois de voltar 24h).
//
// ⚠️ CAVEAT DOCUMENTADO: a normalizacao para `+0000` quebra a regra quando a
// conta esta num fuso POSITIVO — a meia-noite local vira 21:00 do dia ANTERIOR
// em UTC, e o dia sai um antes. Sem conta real para confirmar qual forma o Graph
// devolve, a correcao (aplicar o fuso da conta antes de arredondar) fica isolada
// aqui, e conferir isso e item do card VAL-3 em
// docs/pendencias-f2-deploy-e-fontes-de-dados.md.
export function dayFromEndTime(raw: unknown): Date | null {
  if (typeof raw !== 'string') {
    return null;
  }
  // O offset e exigido na forma, mas nao entra na conta: a string traz o relogio
  // local, e e o relogio local que define o dia.
  const match = END_TIME.exec(raw.trim());
  if (!match) {
    return null;
  }
  const [, year, month, day, hour, minute, second] = match;
  const wallClock = Date.UTC(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hour),
    Number(minute),
    Number(second),
  );
  if (Number.isNaN(wallClock)) {
    return null;
  }
  return new Date(Math.floor((wallClock - DAY_MS) / DAY_MS) * DAY_MS);
}

function insightEntries(
  response: InstagramInsightsResponse,
): InstagramInsightEntry[] {
  return Array.isArray(response.data)
    ? (response.data as InstagramInsightEntry[]).filter(
        (entry): entry is InstagramInsightEntry =>
          typeof entry === 'object' && entry !== null,
      )
    : [];
}

function metricName(entry: InstagramInsightEntry): string | null {
  const name = toIdString(entry.name);
  if (name === null) {
    return null;
  }
  return METRIC_RENAMES[name] ?? name;
}

// FORMATO 1 — serie temporal (`period=day`, sem `metric_type`): cada entrada
// traz uma lista de valores, um por dia da janela.
export function normalizeSeriesResponse(
  response: InstagramInsightsResponse,
): MetricPointInput[] {
  const points: MetricPointInput[] = [];
  for (const entry of insightEntries(response)) {
    const metric = metricName(entry);
    if (metric === null || !Array.isArray(entry.values)) {
      continue;
    }
    for (const raw of entry.values as InsightValue[]) {
      if (typeof raw !== 'object' || raw === null) {
        continue;
      }
      const ts = dayFromEndTime(raw.end_time);
      const value = toNumber(raw.value);
      // Campo ausente e OMITIDO, nunca convertido em zero: "nao veio dado" e
      // "aconteceu zero vez" nao sao a mesma afirmacao (regra da F2-T3).
      if (ts === null || value === null) {
        continue;
      }
      points.push({ metric, value, ts, dimensions: { level: 'account' } });
    }
  }
  return points;
}

// FORMATO 2 — agregado do periodo (`metric_type=total_value`): um numero para a
// janela inteira, sem `end_time`. O adapter pede UM DIA por vez e passa qual e —
// e por isso que o dia entra por parametro aqui, em vez de sair do payload.
export function normalizePeriodResponse(
  response: InstagramInsightsResponse,
  day: Date,
): MetricPointInput[] {
  const points: MetricPointInput[] = [];
  for (const entry of insightEntries(response)) {
    const metric = metricName(entry);
    const total = entry.total_value;
    if (metric === null || typeof total !== 'object' || total === null) {
      continue;
    }
    const value = toNumber((total as { value?: unknown }).value);
    if (value === null) {
      continue;
    }
    points.push({
      metric,
      value,
      ts: day,
      dimensions: { level: 'account' },
    });
  }
  return points;
}

// Instante da publicacao do post. Aceita ISO com offset (o que o Graph manda).
function toInstant(raw: unknown): Date | null {
  if (typeof raw !== 'string' || raw.trim() === '') {
    return null;
  }
  const parsed = new Date(raw.trim());
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

// FORMATO 3 — lifetime por post, ja embutido na listagem de midia via field
// expansion (`insights.metric(...)`).
//
// ⚠️ SEMANTICA: metrica de post e TOTAL DESDE A PUBLICACAO, nao do dia. O ponto
// e ancorado no instante da publicacao, e o ON CONFLICT DO UPDATE da ingestao o
// ATUALIZA a cada rodada — e um snapshot do valor mais recente, nao uma serie de
// crescimento. Consequencia honesta: o post congela quando sai da janela de
// lookback (acompanhar a cauda longa pede uma janela de refresh propria).
//
// 🔒 So o `media_id` vira dimensao. `media_type`/`media_product_type` NAO entram:
// dimensao participa do hash de idempotencia, e o Meta ja mudou o product_type
// de midia existente (a conversao de IGTV em Reels) — isso forkaria a serie em
// duas e orfanaria o historico. Tipo de midia e catalogo, nao dimensao.
export function normalizeMediaNode(
  node: InstagramMediaNode,
): MetricPointInput[] {
  const mediaId = toIdString(node.id);
  const ts = toInstant(node.timestamp);
  if (mediaId === null || ts === null) {
    return [];
  }
  const insights = node.insights;
  if (typeof insights !== 'object' || insights === null) {
    return [];
  }

  const dimensions: Dimensions = { level: 'media', media_id: mediaId };
  const points: MetricPointInput[] = [];
  for (const entry of insightEntries(insights)) {
    const metric = metricName(entry);
    if (metric === null) {
      continue;
    }
    // Lifetime aparece ora como `values[0].value`, ora como `total_value.value`,
    // dependendo da metrica e da versao — aceitar os dois evita perder o ponto
    // por um detalhe de forma.
    const total = entry.total_value;
    const fromTotal =
      typeof total === 'object' && total !== null
        ? toNumber((total as { value?: unknown }).value)
        : null;
    const first = Array.isArray(entry.values)
      ? (entry.values as InsightValue[])[0]
      : undefined;
    const fromValues =
      typeof first === 'object' && first !== null
        ? toNumber(first.value)
        : null;

    const value = fromTotal ?? fromValues;
    if (value === null) {
      continue;
    }
    points.push({ metric, value, ts, dimensions: { ...dimensions } });
  }
  return points;
}

// Nos de midia da resposta. Payload sem `data` utilizavel e pagina vazia —
// resposta malformada nao derruba a janela.
export function mediaNodes(
  response: InstagramMediaResponse,
): InstagramMediaNode[] {
  return Array.isArray(response.data)
    ? (response.data as InstagramMediaNode[]).filter(
        (node): node is InstagramMediaNode =>
          typeof node === 'object' && node !== null,
      )
    : [];
}

// Total de seguidores do no do usuario. `ts` vem do adapter (o ultimo dia
// completo da janela) — ver a guarda que impede carimbar o total de hoje numa
// data antiga.
export function followersPoint(
  node: { followers_count?: unknown },
  ts: Date,
): MetricPointInput | null {
  const value = toNumber(node.followers_count);
  if (value === null) {
    return null;
  }
  return {
    metric: FOLLOWERS_TOTAL_METRIC,
    value,
    ts,
    dimensions: { level: 'account' },
  };
}
