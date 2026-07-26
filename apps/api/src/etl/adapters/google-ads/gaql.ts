// Montagem das consultas GAQL (Google Ads Query Language) do adapter F2-T4.
// Modulo PURO: so texto, sem rede, sem env, sem credencial.
//
// 🔒 Nada aqui interpola texto vindo do usuario ou do provedor. Os campos sao
// constantes deste arquivo e as datas so chegam por `DateRange`, que o adapter
// deriva de `Date` (formato garantido por construcao, nunca digitado). O id da
// conta nem passa por aqui: ele vive no PATH da URL, validado no adapter.

export type GoogleAdsLevel = 'account' | 'campaign' | 'ad_group';

export const GOOGLE_ADS_LEVELS: readonly GoogleAdsLevel[] = [
  'account',
  'campaign',
  'ad_group',
] as const;

export function isGoogleAdsLevel(value: string): value is GoogleAdsLevel {
  return (GOOGLE_ADS_LEVELS as readonly string[]).includes(value);
}

// Intervalo INCLUSIVO nos dois lados, como o `BETWEEN` do GAQL espera (a janela
// do framework e [start, end) — a conversao e do adapter).
export interface DateRange {
  since: string;
  until: string;
}

// De qual recurso cada nivel sai. `account` le `customer`: o nome do nosso
// nivel acompanha o Meta (`level=account`), o do recurso acompanha o Google.
const LEVEL_RESOURCE: Record<GoogleAdsLevel, string> = {
  account: 'customer',
  campaign: 'campaign',
  ad_group: 'ad_group',
};

// Ids selecionados por nivel — o proprio e os do pai. NENHUM campo de nome
// (`campaign.name`, `ad_group.name`): nome nao vira dimensao (entra no hash de
// idempotencia; renomear forkaria a serie), entao nem se pede. Field selection
// menor tambem e menos operacao cara na cota.
const LEVEL_ID_FIELDS: Record<GoogleAdsLevel, readonly string[]> = {
  account: [],
  campaign: ['campaign.id'],
  ad_group: ['campaign.id', 'ad_group.id'],
};

// As escalares + as duas metricas de conversao agregadas do proprio Google.
const METRIC_FIELDS = [
  'metrics.cost_micros',
  'metrics.impressions',
  'metrics.clicks',
  'metrics.ctr',
  'metrics.average_cpc',
  'metrics.average_cpm',
  'metrics.conversions',
  'metrics.cost_per_conversion',
] as const;

// Consulta segmentada por categoria de acao de conversao. So metrica de
// conversao entra: com `segments.conversion_action_category` o Google nao
// atribui custo/impressao por acao, entao pedir `cost_micros` aqui seria pedir
// um numero que nao significa o que parece.
const CONVERSION_FIELDS = [
  'metrics.conversions',
  'segments.conversion_action_category',
] as const;

function select(
  fields: readonly string[],
  level: GoogleAdsLevel,
  range: DateRange,
): string {
  const columns = [...LEVEL_ID_FIELDS[level], ...fields, 'segments.date'];
  return (
    `SELECT ${columns.join(', ')} ` +
    `FROM ${LEVEL_RESOURCE[level]} ` +
    `WHERE segments.date BETWEEN '${range.since}' AND '${range.until}'`
  );
}

// Consulta principal do nivel: uma linha por entidade por dia
// (`segments.date` e o que quebra por dia — nao existe "time_increment" aqui).
export function buildMetricsQuery(
  level: GoogleAdsLevel,
  range: DateRange,
): string {
  return select(METRIC_FIELDS, level, range);
}

// Consulta das conversoes por categoria. E uma SEGUNDA chamada por nivel (o
// Google nao devolve o agregado e o detalhe na mesma linha), logo dobra as
// operacoes do dia — por isso e desligavel por env.
export function buildConversionQuery(
  level: GoogleAdsLevel,
  range: DateRange,
): string {
  return select(CONVERSION_FIELDS, level, range);
}
