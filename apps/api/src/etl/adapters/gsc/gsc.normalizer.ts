import type { MetricPointInput } from '../../adapter.interface';
import type { Dimensions } from '../../dimensions';

// Parsing e normalizacao do Search Analytics do Google Search Console (F2-T6).
// Modulo PURO, como os normalizers das outras tres fontes.
//
// ⚠️ Tudo aqui e DADO NAO CONFIAVEL (CLAUDE.md). Nada do payload vira nome de
// metrica, chave de dimensao ou caminho de URL: as chaves sao nossas, e do
// provedor so entram VALORES.

export type GscLevel = 'site' | 'query' | 'page';

export const GSC_LEVELS: readonly GscLevel[] = ['site', 'query', 'page'];

export function isGscLevel(value: string): value is GscLevel {
  return (GSC_LEVELS as readonly string[]).includes(value);
}

// Quais dimensoes cada nivel pede ao GSC — e, principalmente, EM QUE ORDEM.
//
// 🔴 A resposta nao vem com rotulo: `keys` e um array posicional que espelha
// exatamente este array. Trocar a ordem aqui (ou pedir dimensao a mais na
// requisicao) faria uma query virar uma URL na hora de gravar, sem erro nenhum —
// e por isso que este mapa e a unica fonte da verdade dos dois lados.
//
// Cada nivel e uma CONSULTA SEPARADA de proposito. Pedir `[date, query, page]`
// numa consulta so traria toda query x toda pagina: a serie explode para
// responder uma pergunta que quase ninguem faz.
export const LEVEL_DIMENSIONS: Record<GscLevel, readonly string[]> = {
  site: ['date'],
  query: ['date', 'query'],
  page: ['date', 'page'],
};

// Qual dimensao NOSSA recebe a segunda chave de cada nivel.
const LEVEL_KEY_DIMENSION: Record<GscLevel, string | null> = {
  site: null,
  query: 'query',
  page: 'page',
};

const asIs = (value: number): number => value;
// O GSC devolve CTR como fracao (0.0352); o Google Ads tambem, e a F2-T4 fechou
// que a coluna `ctr` do projeto e PERCENTUAL (o Meta ja entrega assim). Sem esta
// linha, comparar busca organica com trafego pago no mesmo grafico estaria
// silenciosamente errado por um fator de 100.
const toPercent = (value: number): number => value * 100;

interface GscMetric {
  metric: string;
  field: string;
  transform: (value: number) => number;
}

const METRICS: readonly GscMetric[] = [
  { metric: 'clicks', field: 'clicks', transform: asIs },
  { metric: 'impressions', field: 'impressions', transform: asIs },
  { metric: 'ctr', field: 'ctr', transform: toPercent },
  // Posicao media na SERP. Coluna nova, so do organico — e a unica metrica do
  // projeto em que MENOR e melhor.
  { metric: 'position', field: 'position', transform: asIs },
];

export interface GscRow {
  keys?: unknown;
  clicks?: unknown;
  impressions?: unknown;
  ctr?: unknown;
  position?: unknown;
  [field: string]: unknown;
}

export interface GscQueryResponse {
  rows?: unknown;
  responseAggregationType?: unknown;
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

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

// A primeira chave e sempre `date`, no formato "YYYY-MM-DD".
//
// ⚠️ FUSO: o GSC reporta no fuso do PACIFICO (America/Los_Angeles). Gravamos
// como meia-noite UTC — mesma convencao (e mesma ressalva) das outras tres
// fontes: o deslocamento e constante, nao erro de agregacao diaria.
function toTimestamp(raw: unknown): Date | null {
  if (typeof raw !== 'string' || !DATE_ONLY.test(raw)) {
    return null;
  }
  const parsed = new Date(`${raw}T00:00:00.000Z`);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

// Uma linha da resposta -> pontos normalizados.
//
// 🔒 Aqui `query` e `page` PODEM ser dimensao, ao contrario do nome de campanha
// (F2-T3) e do tipo de midia (F2-T5). A diferenca nao e de gosto: aqueles eram
// ATRIBUTOS MUTAVEIS de uma entidade — renomear forkaria a serie pelo hash de
// idempotencia. Estes sao a PROPRIA IDENTIDADE da linha: uma URL nao e o nome de
// uma pagina, e a pagina; o termo buscado nao descreve o dado, ele E o dado.
//
// Linha com `keys` fora do formato do nivel devolve []; o chamador conta e loga
// quantas cairam (nao e catch silencioso).
export function normalizeRow(row: GscRow, level: GscLevel): MetricPointInput[] {
  const expected = LEVEL_DIMENSIONS[level];
  if (!Array.isArray(row.keys) || row.keys.length !== expected.length) {
    return [];
  }
  const keys = row.keys as unknown[];

  const ts = toTimestamp(keys[0]);
  if (ts === null) {
    return [];
  }

  const dimensions: Dimensions = { level };
  const keyDimension = LEVEL_KEY_DIMENSION[level];
  if (keyDimension !== null) {
    const value = keys[1];
    if (typeof value !== 'string' || value.trim() === '') {
      // Sem o termo/URL a linha nao identifica serie nenhuma: gravar so
      // `{level:'query'}` faria todas as queries do dia colidirem numa chave de
      // idempotencia so, e uma sobrescreveria a outra pelo ON CONFLICT.
      return [];
    }
    dimensions[keyDimension] = value;
  }

  const points: MetricPointInput[] = [];
  for (const spec of METRICS) {
    const raw = toNumber(row[spec.field]);
    // Campo ausente e OMITIDO, nunca convertido em zero — regra da F2-T3.
    // Importa especialmente aqui: `position` 0 significaria "1o lugar
    // absoluto", o oposto de "nao sei a posicao".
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

// Linhas da resposta. Payload sem `rows` (ou com `rows` que nao e array) e
// tratado como pagina vazia — e o caso NORMAL aqui, nao um erro: o GSC devolve
// vazio para os dias que ainda nao fechou (ver a defasagem no adapter).
export function searchRows(response: GscQueryResponse): GscRow[] {
  return Array.isArray(response.rows)
    ? (response.rows as GscRow[]).filter(
        (row): row is GscRow => typeof row === 'object' && row !== null,
      )
    : [];
}
