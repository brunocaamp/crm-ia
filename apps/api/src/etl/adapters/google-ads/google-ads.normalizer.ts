import type { MetricPointInput } from '../../adapter.interface';
import type { Dimensions } from '../../dimensions';
import type { GoogleAdsLevel } from './gaql';

// Parsing e normalizacao da resposta do Google Ads API (F2-T4). Modulo PURO,
// pela mesma razao do `meta-insights.normalizer.ts`: e a parte que precisa de
// teste denso, e teste denso pede funcao sem rede/banco/credencial.
//
// ⚠️ Tudo aqui e DADO NAO CONFIAVEL (CLAUDE.md). Nada do payload vira nome de
// metrica, chave de dimensao ou caminho de URL: as chaves sao nossas, e do
// provedor so entram VALORES (ids e numeros).
//
// A resposta e proto3 JSON: campos em camelCase (`costMicros`), int64
// serializado como STRING ("12034") e double como numero.

// Um recurso da linha (campaign, adGroup...). Campos livres: volta o que a
// GAQL pediu — pedimos so `id`, mas o tipo nao mente sobre o que pode chegar.
export interface GoogleAdsResource {
  id?: unknown;
  [field: string]: unknown;
}

// Uma linha de `results`.
export interface GoogleAdsRow {
  campaign?: GoogleAdsResource | null;
  adGroup?: GoogleAdsResource | null;
  metrics?: Record<string, unknown> | null;
  segments?:
    { date?: unknown; conversionActionCategory?: unknown } | null | undefined;
  [field: string]: unknown;
}

export interface GoogleAdsSearchResponse {
  results?: unknown;
  nextPageToken?: unknown;
}

// ---------------------------------------------------------------- unidades
//
// ⚠️ ESTE BLOCO E A TRADUCAO. O Google fala em micros (moeda × 1e6) e devolve
// CTR como FRACAO; o Meta (F2-T3) fala na unidade da conta e devolve CTR em
// PERCENTUAL. O card pede "mesmas colunas semanticas", entao quem se ajusta e o
// Google — se as duas fontes gravassem `ctr` em escalas diferentes, qualquer
// comparacao no dashboard estaria silenciosamente errada.
//
// Sem credencial real do Google neste ambiente, esta tabela e a primeira coisa
// que uma validacao contra conta real deve conferir; por isso ela e uma tabela,
// e nao seis conversoes espalhadas pelo arquivo.
const fromMicros = (value: number): number => value / 1_000_000;
const toPercent = (value: number): number => value * 100;
const asIs = (value: number): number => value;

interface ScalarMetric {
  // Nome que gravamos (o mesmo do Meta).
  metric: string;
  // Campo na resposta do Google (camelCase).
  field: string;
  transform: (value: number) => number;
}

const SCALAR_METRICS: readonly ScalarMetric[] = [
  { metric: 'spend', field: 'costMicros', transform: fromMicros },
  { metric: 'impressions', field: 'impressions', transform: asIs },
  { metric: 'clicks', field: 'clicks', transform: asIs },
  { metric: 'ctr', field: 'ctr', transform: toPercent },
  { metric: 'cpc', field: 'averageCpc', transform: fromMicros },
  { metric: 'cpm', field: 'averageCpm', transform: fromMicros },
];

// Conversoes agregadas do proprio Google, sob a convencao da F2-T3
// (`actions`/`cost_per_action` com dimensao `action_type`).
const AGGREGATE_METRICS: readonly ScalarMetric[] = [
  { metric: 'actions', field: 'conversions', transform: asIs },
  {
    metric: 'cost_per_action',
    field: 'costPerConversion',
    transform: fromMicros,
  },
];

// O `action_type` das metricas agregadas.
//
// Por que existe: no Meta toda conversao tem um tipo (`lead`, `purchase`), e a
// F2-T3 fechou que conversao NUNCA vira agregado nosso. O Google ja publica um
// agregado proprio — a coluna "Conversoes", que soma as acoes marcadas para
// entrar nela — e o CPA correspondente. Guardar isso com um action_type
// explicito e o que mantem a mesma coluna semantica sem fingir que o numero se
// refere a um tipo especifico.
//
// ⚠️ Vale a mesma regra da F2-T3: NUNCA somar `actions` entre `action_type`.
// Aqui `all` CONTEM as categorias detalhadas; somar seria contar duas vezes.
export const ALL_ACTIONS = 'all';

// Qual id IDENTIFICA a entidade em cada nivel, e quais ids de pai acompanham.
// Sem o id proprio a linha e inutilizavel: duas campanhas cairiam na mesma
// chave de idempotencia (`{level:campaign}`) e uma sobrescreveria a outra
// pelo ON CONFLICT (licao da F2-T3).
interface LevelIds {
  own: string | null;
  fields: readonly { dimension: string; resource: 'campaign' | 'adGroup' }[];
}

const LEVEL_IDS: Record<GoogleAdsLevel, LevelIds> = {
  account: { own: null, fields: [] },
  campaign: {
    own: 'campaign_id',
    fields: [{ dimension: 'campaign_id', resource: 'campaign' }],
  },
  ad_group: {
    own: 'ad_group_id',
    fields: [
      { dimension: 'campaign_id', resource: 'campaign' },
      { dimension: 'ad_group_id', resource: 'adGroup' },
    ],
  },
};

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

// String/numero -> numero. Ausente, vazio ou nao-numerico vira `null` e o ponto
// NAO e emitido. Nunca vira 0: "sem clique registrado" e "custo por clique
// zero" nao sao a mesma afirmacao (mesma regra do adapter Meta).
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

// `segments.date` vem como "YYYY-MM-DD".
//
// ⚠️ FUSO: e o dia LOCAL da conta (o Google reporta na timezone do customer).
// Gravamos como meia-noite UTC — igual ao Meta, e pela mesma razao: converter
// exigiria ler a timezone da conta a cada janela. Contas fora de UTC tem
// deslocamento constante, nao erro de agregacao diaria.
function toTimestamp(raw: unknown): Date | null {
  if (typeof raw !== 'string' || !DATE_ONLY.test(raw)) {
    return null;
  }
  const parsed = new Date(`${raw}T00:00:00.000Z`);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function metricsOf(row: GoogleAdsRow): Record<string, unknown> {
  const metrics = row.metrics;
  return typeof metrics === 'object' && metrics !== null ? metrics : {};
}

function resourceId(
  row: GoogleAdsRow,
  resource: 'campaign' | 'adGroup',
): string | null {
  const node = row[resource];
  if (typeof node !== 'object' || node === null) {
    return null;
  }
  return toIdString((node as { id?: unknown }).id);
}

// Dimensoes da linha, ou null se faltar o id do proprio nivel.
//
// 🔒 So IDs viram dimensao — nada de `campaign.name`/`ad_group.name`. As
// dimensoes entram no hash de idempotencia: renomear uma campanha forkaria a
// serie em duas e o historico anterior viraria orfao. Resolver nome e trabalho
// do catalogo de entidades (card de dashboards).
function dimensionsFor(
  row: GoogleAdsRow,
  level: GoogleAdsLevel,
): Dimensions | null {
  const spec = LEVEL_IDS[level];
  const dimensions: Dimensions = { level };
  for (const field of spec.fields) {
    const id = resourceId(row, field.resource);
    if (id !== null) {
      dimensions[field.dimension] = id;
    }
  }
  if (spec.own !== null && dimensions[spec.own] === undefined) {
    return null;
  }
  return dimensions;
}

function pointsFromMetrics(
  row: GoogleAdsRow,
  table: readonly ScalarMetric[],
  ts: Date,
  dimensions: Dimensions,
): MetricPointInput[] {
  const metrics = metricsOf(row);
  const points: MetricPointInput[] = [];
  for (const spec of table) {
    const raw = toNumber(metrics[spec.field]);
    if (raw === null) {
      continue;
    }
    points.push({
      metric: spec.metric,
      value: spec.transform(raw),
      ts,
      dimensions: { ...dimensions },
    });
  }
  return points;
}

// Uma linha da consulta principal -> pontos normalizados.
// Linha sem `segments.date` utilizavel ou sem o id do proprio nivel devolve [];
// o chamador conta e loga quantas cairam (nao e catch silencioso).
export function normalizeMetricsRow(
  row: GoogleAdsRow,
  level: GoogleAdsLevel,
): MetricPointInput[] {
  const ts = toTimestamp(row.segments?.date);
  if (ts === null) {
    return [];
  }
  const dimensions = dimensionsFor(row, level);
  if (dimensions === null) {
    return [];
  }

  return [
    ...pointsFromMetrics(row, SCALAR_METRICS, ts, dimensions),
    ...pointsFromMetrics(row, AGGREGATE_METRICS, ts, {
      ...dimensions,
      action_type: ALL_ACTIONS,
    }),
  ];
}

// `LEAD` -> `lead`. As categorias sao um enum FECHADO do Google (~25 valores),
// entao aqui NAO existe allowlist — ao contrario do Meta, cujo `action_type` e
// uma lista aberta que traria dezenas de eventos de engajamento por linha.
// `UNSPECIFIED`/`UNKNOWN` sao os valores que o proto usa para "nao sei": nao
// dizem nada e ficam de fora.
function toActionType(raw: unknown): string | null {
  const value = toIdString(raw);
  if (value === null) {
    return null;
  }
  const normalized = value.toLowerCase();
  return normalized === 'unspecified' || normalized === 'unknown'
    ? null
    : normalized;
}

// Uma linha da consulta segmentada -> um ponto `actions{action_type}`.
// Nao ha `cost_per_action` aqui DE PROPOSITO: o Google nao atribui custo por
// acao de conversao, e dividir custo pelas conversoes da categoria seria um
// numero NOSSO — exatamente o que a convencao da F2-T3 proibe.
export function normalizeConversionRow(
  row: GoogleAdsRow,
  level: GoogleAdsLevel,
): MetricPointInput[] {
  const ts = toTimestamp(row.segments?.date);
  if (ts === null) {
    return [];
  }
  const actionType = toActionType(row.segments?.conversionActionCategory);
  if (actionType === null) {
    return [];
  }
  const dimensions = dimensionsFor(row, level);
  if (dimensions === null) {
    return [];
  }
  const value = toNumber(metricsOf(row).conversions);
  if (value === null) {
    return [];
  }
  return [
    {
      metric: 'actions',
      value,
      ts,
      dimensions: { ...dimensions, action_type: actionType },
    },
  ];
}

// Linhas da resposta. Payload sem `results` (ou com `results` que nao e array)
// e tratado como pagina vazia — resposta malformada nao derruba a janela.
export function searchRows(response: GoogleAdsSearchResponse): GoogleAdsRow[] {
  return Array.isArray(response.results)
    ? (response.results as GoogleAdsRow[]).filter(
        (row): row is GoogleAdsRow => typeof row === 'object' && row !== null,
      )
    : [];
}

// Cursor da proxima pagina, quando ha uma. String vazia conta como ausencia (o
// proto3 JSON omite campo vazio, mas nem todo servidor respeita isso).
export function nextPageToken(
  response: GoogleAdsSearchResponse,
): string | undefined {
  const token = response.nextPageToken;
  return typeof token === 'string' && token.trim() !== '' ? token : undefined;
}
