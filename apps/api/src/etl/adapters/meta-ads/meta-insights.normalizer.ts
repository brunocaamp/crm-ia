import type { MetricPointInput } from '../../adapter.interface';
import type { Dimensions } from '../../dimensions';

// Parsing e normalizacao da resposta do Meta Marketing API (Insights), F2-T3.
// Modulo PURO de proposito: nao chama rede, nao le env, nao conhece o cofre —
// e a parte que precisa de teste denso, e teste denso pede funcao pura.
//
// ⚠️ Tudo aqui e DADO NAO CONFIAVEL (CLAUDE.md). Nada do payload vira nome de
// metrica, chave de dimensao ou caminho de URL: as chaves sao nossas, e do
// provedor so entram VALORES (ids e numeros).

export type MetaLevel = 'account' | 'campaign' | 'adset' | 'ad';

export const META_LEVELS: readonly MetaLevel[] = [
  'account',
  'campaign',
  'adset',
  'ad',
] as const;

export function isMetaLevel(value: string): value is MetaLevel {
  return (META_LEVELS as readonly string[]).includes(value);
}

// Uma entrada de `actions` / `cost_per_action_type`. O Meta manda os numeros
// como string.
interface MetaActionEntry {
  action_type?: unknown;
  value?: unknown;
}

// Uma linha do Insights. Campos livres: o que pedimos em `fields` volta aqui, e
// o Meta OMITE o que nao se aplica (nao manda zero).
export interface MetaInsightsRow {
  date_start?: unknown;
  campaign_id?: unknown;
  adset_id?: unknown;
  ad_id?: unknown;
  actions?: unknown;
  cost_per_action_type?: unknown;
  [field: string]: unknown;
}

export interface MetaInsightsResponse {
  data?: unknown;
  paging?: {
    cursors?: { after?: unknown };
    // A EXISTENCIA de `next` e o sinal confiavel de "tem mais pagina". A URL
    // em si nunca e seguida (ver meta-ads.adapter.ts).
    next?: unknown;
  };
}

// Metricas escalares: nome no Meta == nome que gravamos. Manter igual evita uma
// tabela de traducao que ninguem lembra de atualizar.
const SCALAR_METRICS = [
  'spend',
  'impressions',
  'clicks',
  'ctr',
  'cpc',
  'cpm',
] as const;

// Qual id IDENTIFICA a entidade em cada nivel, e quais ids de pai acompanham.
// Sem o id proprio a linha e inutilizavel: duas campanhas cairiam na mesma
// chave de idempotencia (`{level:campaign}`) e uma sobrescreveria a outra.
const LEVEL_OWN_ID: Record<MetaLevel, string | null> = {
  account: null,
  campaign: 'campaign_id',
  adset: 'adset_id',
  ad: 'ad_id',
};

const LEVEL_ID_FIELDS: Record<MetaLevel, readonly string[]> = {
  account: [],
  campaign: ['campaign_id'],
  adset: ['campaign_id', 'adset_id'],
  ad: ['campaign_id', 'adset_id', 'ad_id'],
};

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

// String -> numero. O Meta manda tudo como string ("349.02"); ausente, vazio ou
// nao-numerico vira `null` e o ponto simplesmente NAO e emitido. Nunca vira 0:
// "sem clique registrado" e "custo zero" nao sao a mesma afirmacao, e um zero
// inventado estragaria qualquer media no dashboard.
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

// `date_start` vem como "YYYY-MM-DD" (com time_increment=1, um dia por linha).
//
// ⚠️ FUSO: a data e o dia LOCAL da ad account (o Meta reporta na timezone da
// conta). Gravamos como meia-noite UTC — converter de verdade exigiria ler a
// timezone da conta a cada janela. Consequencia pratica: contas fora de UTC tem
// deslocamento constante, nao erro de agregacao diaria. Follow-up documentado.
function toTimestamp(raw: unknown): Date | null {
  if (typeof raw !== 'string' || !DATE_ONLY.test(raw)) {
    return null;
  }
  const parsed = new Date(`${raw}T00:00:00.000Z`);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function actionEntries(raw: unknown): MetaActionEntry[] {
  return Array.isArray(raw) ? (raw as MetaActionEntry[]) : [];
}

// Pontos de uma lista de acoes (`actions` ou `cost_per_action_type`), um por
// action_type da allowlist. A allowlist e o que impede uma linha virar 30
// pontos de engajamento que ninguem vai olhar.
function pointsFromActions(
  raw: unknown,
  metric: string,
  ts: Date,
  baseDimensions: Dimensions,
  conversionActions: ReadonlySet<string>,
): MetricPointInput[] {
  const points: MetricPointInput[] = [];
  for (const entry of actionEntries(raw)) {
    const actionType = toIdString(entry.action_type);
    if (actionType === null || !conversionActions.has(actionType)) {
      continue;
    }
    const value = toNumber(entry.value);
    if (value === null) {
      continue;
    }
    points.push({
      metric,
      value,
      ts,
      dimensions: { ...baseDimensions, action_type: actionType },
    });
  }
  return points;
}

// Uma linha do Insights -> pontos normalizados.
//
// Convencao de "conversoes, CPL/CPA" do card (decisao de review): NAO existe
// metrica agregada `conversions` nossa. O Meta ja tem uma metrica com esse nome
// e definicao propria — somar action_types e chamar de conversao contradiria o
// numero dele, e tipos sobrepostos (`lead` e `offsite_conversion.fb_pixel_lead`
// contam o mesmo evento) fariam contagem dupla. Entao:
//   conversoes = `actions`         com dimensao action_type
//   CPL/CPA    = `cost_per_action` com dimensao action_type (valor do Meta)
//
// Linha sem `date_start` utilizavel ou sem o id do proprio nivel devolve []; o
// chamador conta e loga quantas caíram (nao e catch silencioso).
export function normalizeInsightsRow(
  row: MetaInsightsRow,
  level: MetaLevel,
  conversionActions: ReadonlySet<string>,
): MetricPointInput[] {
  const ts = toTimestamp(row.date_start);
  if (ts === null) {
    return [];
  }

  const dimensions: Dimensions = { level };
  for (const field of LEVEL_ID_FIELDS[level]) {
    const id = toIdString(row[field]);
    if (id !== null) {
      dimensions[field] = id;
    }
  }
  const ownIdField = LEVEL_OWN_ID[level];
  if (ownIdField !== null && dimensions[ownIdField] === undefined) {
    return [];
  }

  // 🔒 So IDs viram dimensao — nada de campaign_name/adset_name/ad_name. As
  // dimensoes entram no hash de idempotencia: renomear uma campanha forkaria a
  // serie em duas, e o historico anterior viraria orfao. Resolver nome e
  // trabalho do catalogo de entidades (card de dashboards).
  const points: MetricPointInput[] = [];
  for (const metric of SCALAR_METRICS) {
    const value = toNumber(row[metric]);
    if (value !== null) {
      points.push({ metric, value, ts, dimensions: { ...dimensions } });
    }
  }

  points.push(
    ...pointsFromActions(
      row.actions,
      'actions',
      ts,
      dimensions,
      conversionActions,
    ),
    ...pointsFromActions(
      row.cost_per_action_type,
      'cost_per_action',
      ts,
      dimensions,
      conversionActions,
    ),
  );

  return points;
}

// Linhas da resposta. Payload sem `data` (ou com `data` que nao e array) e
// tratado como pagina vazia — resposta malformada nao derruba a janela.
export function insightsRows(
  response: MetaInsightsResponse,
): MetaInsightsRow[] {
  return Array.isArray(response.data)
    ? (response.data as MetaInsightsRow[]).filter(
        (row): row is MetaInsightsRow =>
          typeof row === 'object' && row !== null,
      )
    : [];
}
