import type {
  MeasureDefinition,
  MetricDefinition,
  RatioDefinition,
  ResolvedMetric,
} from './metric-definition';

// O REGISTRO: a definicao unica de cada metrica (F2-T7). Dashboards, comparacao
// de periodos e "Explain this metric" leem daqui — nao existe segundo lugar
// onde um CTR seja definido.
//
// Ids de fonte sao string literal de proposito (a coluna `source` e `text`
// justamente para nao exigir migration por adapter novo). O spec confere que
// batem com os `*_SOURCE_ID` dos adapters.
const META_ADS = 'meta_ads';
const GOOGLE_ADS = 'google_ads';
const INSTAGRAM = 'instagram_insights';
const GSC = 'gsc';

const PAID = [META_ADS, GOOGLE_ADS] as const;

// Grupos de dimensao por familia de fonte. Cada medida declara a UNIAO dos
// grupos das fontes que a emitem; as metricas derivadas usam a INTERSECAO dos
// componentes (ver `resolve`).
const PAID_DIMS = [
  'level',
  'campaign_id',
  'adset_id', // Meta
  'ad_id', // Meta
  'ad_group_id', // Google Ads
] as const;
const SEARCH_DIMS = ['level', 'query', 'page'] as const;
const MEDIA_DIMS = ['level', 'media_id'] as const;

const ACTION_DIMS = [...PAID_DIMS, 'action_type'] as const;

// Dimensoes que sao COLUNA de metric_points, nao chave de `dimensions`. Valem
// para toda metrica (e util agrupar por fonte para comparar pago x organico).
export const COLUMN_DIMENSIONS = ['source', 'account_id'] as const;

// 🔴 EXIGENCIA IMPLICITA, e a mais importante do arquivo: toda medida que
// carrega `level` EXIGE `level`, sem precisar declarar.
//
// Os adapters ingerem a mesma conta em varios niveis — o Meta grava conta,
// campanha e adset da mesma janela, e o investimento da conta E a soma do
// investimento das campanhas. Um `SUM(spend)` sem fixar o nivel soma o mesmo
// dinheiro tres vezes, e o numero ainda parece plausivel. Como regra derivada
// (e nao um campo repetido em 14 entradas), medida nova herda a protecao de
// graca — do mesmo jeito que os limites do sink no nucleo do ETL.
const IMPLICITLY_REQUIRED = 'level';

function requirementsOf(measure: MeasureDefinition): readonly string[] {
  const declared = measure.requiresDimension ?? [];
  return measure.dimensions.includes(IMPLICITLY_REQUIRED)
    ? [...new Set([IMPLICITLY_REQUIRED, ...declared])]
    : declared;
}

function union(...groups: readonly (readonly string[])[]): readonly string[] {
  return [...new Set(groups.flat())];
}

const MEASURES: readonly MeasureDefinition[] = [
  {
    id: 'spend',
    kind: 'measure',
    storedMetric: 'spend',
    label: 'Investimento',
    description: 'Valor gasto na plataforma de midia paga.',
    unit: 'currency',
    aggregation: { kind: 'sum' },
    dimensions: PAID_DIMS,
    additive: true,
    sources: PAID,
    // ⚠️ Nao gravamos a moeda da conta (F2-T1 nao coleta currency): somar contas
    // em moedas diferentes soma numeros incomparaveis. Follow-up registrado.
    note: 'Somado sem conversao de moeda — contas em moedas diferentes nao devem ser agregadas juntas.',
  },
  {
    id: 'impressions',
    kind: 'measure',
    storedMetric: 'impressions',
    label: 'Impressoes',
    description: 'Quantas vezes o conteudo foi exibido.',
    unit: 'count',
    aggregation: { kind: 'sum' },
    dimensions: union(PAID_DIMS, SEARCH_DIMS, MEDIA_DIMS),
    additive: true,
    sources: [META_ADS, GOOGLE_ADS, INSTAGRAM, GSC],
  },
  {
    id: 'clicks',
    kind: 'measure',
    storedMetric: 'clicks',
    label: 'Cliques',
    description:
      'Cliques registrados. Em busca organica (GSC) sao cliques no resultado.',
    unit: 'count',
    aggregation: { kind: 'sum' },
    dimensions: union(PAID_DIMS, SEARCH_DIMS),
    additive: true,
    sources: [META_ADS, GOOGLE_ADS, GSC],
  },
  {
    id: 'position',
    kind: 'measure',
    storedMetric: 'position',
    label: 'Posicao media',
    description:
      'Posicao media no resultado de busca. Unica metrica do projeto em que MENOR e melhor.',
    unit: 'rank',
    // 🔴 A media simples trataria um dia de 3 impressoes igual a um de 30 mil.
    aggregation: { kind: 'weighted_avg', weight: 'impressions' },
    dimensions: SEARCH_DIMS,
    additive: true,
    sources: [GSC],
  },
  {
    id: 'actions',
    kind: 'measure',
    storedMetric: 'actions',
    label: 'Conversoes (por tipo)',
    description:
      'Acoes de conversao contadas pela plataforma, sempre por tipo de acao.',
    unit: 'count',
    aggregation: { kind: 'sum' },
    dimensions: ACTION_DIMS,
    additive: true,
    sources: PAID,
    // 🔴 Tipos se sobrepoem (`lead` e `offsite_conversion.fb_pixel_lead` contam
    // o mesmo evento; no Google Ads o tipo `all` CONTEM as categorias). Somar
    // tipos e contagem dupla — dai a exigencia.
    requiresDimension: ['action_type'],
    note: 'Nunca some `actions` entre tipos: os tipos se sobrepoem.',
  },
  {
    id: 'cpa_reported',
    kind: 'measure',
    storedMetric: 'cost_per_action',
    label: 'CPA reportado pela plataforma',
    description:
      'Custo por acao calculado pelo proprio provedor, com a janela de atribuicao dele.',
    unit: 'currency',
    // Ponderado pelas proprias acoes: media simples de CPAs diarios ignoraria
    // que um dia teve 2 conversoes e outro 200.
    aggregation: { kind: 'weighted_avg', weight: 'actions' },
    dimensions: ACTION_DIMS,
    additive: true,
    sources: PAID,
    requiresDimension: ['action_type'],
    // Existe ao lado de `cpa` porque NAO e identidade aritmetica: embute a
    // atribuicao do provedor, que nao reproduzimos. Serve para reconciliar com
    // a UI da plataforma, nao para o dashboard.
    note: 'Para reconciliacao com a plataforma. O numero do dashboard e `cpa`.',
  },
  {
    id: 'reach',
    kind: 'measure',
    storedMetric: 'reach',
    label: 'Alcance',
    description: 'Contas unicas alcancadas.',
    unit: 'count',
    aggregation: { kind: 'sum' },
    dimensions: MEDIA_DIMS,
    // ⚠️ Sao PESSOAS deduplicadas dentro de cada janela: somar dois dias conta
    // duas vezes quem voltou. O numero sai, com aviso.
    additive: false,
    sources: [INSTAGRAM],
    note: 'Deduplicado por janela — a soma de varios dias superestima o alcance real.',
  },
  {
    id: 'followers',
    kind: 'measure',
    storedMetric: 'followers',
    label: 'Seguidores',
    description: 'Total de seguidores da conta (estoque, nao fluxo).',
    unit: 'count',
    // Gauge: vale o ultimo valor de cada conta no periodo; somar dias e absurdo,
    // somar contas e correto.
    aggregation: { kind: 'last' },
    dimensions: ['level'],
    additive: true,
    sources: [INSTAGRAM],
  },
  {
    id: 'followers_gained',
    kind: 'measure',
    storedMetric: 'followers_gained',
    label: 'Seguidores ganhos',
    description: 'Seguidores novos no dia (fluxo).',
    unit: 'count',
    aggregation: { kind: 'sum' },
    dimensions: ['level'],
    additive: true,
    sources: [INSTAGRAM],
  },
  {
    id: 'profile_views',
    kind: 'measure',
    storedMetric: 'profile_views',
    label: 'Visitas ao perfil',
    description: 'Visualizacoes do perfil.',
    unit: 'count',
    aggregation: { kind: 'sum' },
    dimensions: ['level'],
    additive: true,
    sources: [INSTAGRAM],
  },
  {
    id: 'accounts_engaged',
    kind: 'measure',
    storedMetric: 'accounts_engaged',
    label: 'Contas engajadas',
    description: 'Contas unicas que interagiram no periodo.',
    unit: 'count',
    aggregation: { kind: 'sum' },
    dimensions: ['level'],
    additive: false,
    sources: [INSTAGRAM],
    note: 'Deduplicado por janela — a soma de varios dias superestima.',
  },
  {
    id: 'total_interactions',
    kind: 'measure',
    storedMetric: 'total_interactions',
    label: 'Interacoes',
    description: 'Soma das interacoes (curtidas, comentarios, salvamentos...).',
    unit: 'count',
    aggregation: { kind: 'sum' },
    dimensions: MEDIA_DIMS,
    additive: true,
    sources: [INSTAGRAM],
  },
  {
    id: 'likes',
    kind: 'measure',
    storedMetric: 'likes',
    label: 'Curtidas',
    description: 'Curtidas recebidas.',
    unit: 'count',
    aggregation: { kind: 'sum' },
    dimensions: MEDIA_DIMS,
    additive: true,
    sources: [INSTAGRAM],
  },
  {
    id: 'comments',
    kind: 'measure',
    storedMetric: 'comments',
    label: 'Comentarios',
    description: 'Comentarios recebidos.',
    unit: 'count',
    aggregation: { kind: 'sum' },
    dimensions: MEDIA_DIMS,
    additive: true,
    sources: [INSTAGRAM],
  },
  {
    id: 'saves',
    kind: 'measure',
    storedMetric: 'saves',
    label: 'Salvamentos',
    description: 'Vezes que o conteudo foi salvo.',
    unit: 'count',
    aggregation: { kind: 'sum' },
    dimensions: MEDIA_DIMS,
    additive: true,
    sources: [INSTAGRAM],
  },
  {
    id: 'shares',
    kind: 'measure',
    storedMetric: 'shares',
    label: 'Compartilhamentos',
    description: 'Vezes que o conteudo foi compartilhado.',
    unit: 'count',
    aggregation: { kind: 'sum' },
    dimensions: MEDIA_DIMS,
    additive: true,
    sources: [INSTAGRAM],
  },
  {
    id: 'revenue',
    kind: 'measure',
    storedMetric: 'revenue',
    label: 'Receita atribuida',
    description: 'Valor de conversao atribuido pela plataforma.',
    unit: 'currency',
    aggregation: { kind: 'sum' },
    dimensions: ACTION_DIMS,
    additive: true,
    // 🔴 VAZIO DE PROPOSITO: nenhum adapter ingere valor de conversao hoje
    // (F2-T3/T4 pararam em `actions`/`cost_per_action`). E o que torna `roas`
    // indisponivel — sem `if` especial em lugar nenhum. No dia em que um adapter
    // emitir `revenue`, ROAS liga sozinho.
    sources: [],
    requiresDimension: ['action_type'],
    note: 'Nenhuma fonte ingere receita ainda — ver o follow-up de ROAS.',
  },
];

const RATIOS: readonly RatioDefinition[] = [
  {
    id: 'ctr',
    kind: 'ratio',
    label: 'CTR',
    description: 'Cliques por impressao, em percentual.',
    unit: 'percent',
    numerator: 'clicks',
    denominator: 'impressions',
    scale: 100,
  },
  {
    id: 'cpc',
    kind: 'ratio',
    label: 'CPC',
    description: 'Custo por clique.',
    unit: 'currency',
    numerator: 'spend',
    denominator: 'clicks',
    scale: 1,
  },
  {
    id: 'cpm',
    kind: 'ratio',
    label: 'CPM',
    description: 'Custo por mil impressoes.',
    unit: 'currency',
    numerator: 'spend',
    denominator: 'impressions',
    scale: 1000,
  },
  {
    id: 'cpa',
    kind: 'ratio',
    label: 'CPA / CPL',
    description:
      'Custo por acao: investimento dividido pelas acoes de um tipo. CPL e este mesmo calculo com o action_type de lead.',
    unit: 'currency',
    numerator: 'spend',
    denominator: 'actions',
    scale: 1,
    // Nao existe id `cpl` proprio: qual action_type e "lead" varia por conta, e
    // chumbar um aqui recriaria a divergencia de numeros que este card fecha.
    note: 'CPL = esta metrica com `action_type` fixado no tipo de lead da conta.',
  },
  {
    id: 'roas',
    kind: 'ratio',
    label: 'ROAS',
    description: 'Retorno sobre o investimento em midia.',
    unit: 'ratio',
    numerator: 'revenue',
    denominator: 'spend',
    scale: 1,
    note: 'Definida, mas indisponivel: nenhuma fonte ingere `revenue` ainda.',
  },
];

const DEFINITIONS: readonly MetricDefinition[] = [...MEASURES, ...RATIOS];

const BY_ID = new Map<string, MetricDefinition>(
  DEFINITIONS.map((definition) => [definition.id, definition]),
);

const MEASURE_BY_ID = new Map<string, MeasureDefinition>(
  MEASURES.map((measure) => [measure.id, measure]),
);

export class UnknownMetricError extends Error {
  constructor(id: string) {
    super(`metrica desconhecida: ${id}`);
    this.name = 'UnknownMetricError';
  }
}

export function getDefinition(id: string): MetricDefinition | undefined {
  return BY_ID.get(id);
}

export function getMeasure(id: string): MeasureDefinition {
  const measure = MEASURE_BY_ID.get(id);
  if (!measure) {
    // So acontece se uma definicao apontar para um componente inexistente — o
    // spec do registro cobre isso, entao aqui e falha de programacao.
    throw new UnknownMetricError(id);
  }
  return measure;
}

// As medidas que uma metrica le da hypertable, incluindo os PESOS das medias
// ponderadas (a posicao precisa das impressoes na mesma linha).
export function componentsOf(
  definition: MetricDefinition,
): readonly MeasureDefinition[] {
  const measures =
    definition.kind === 'ratio'
      ? [getMeasure(definition.numerator), getMeasure(definition.denominator)]
      : [definition];

  const withWeights: MeasureDefinition[] = [];
  for (const measure of measures) {
    withWeights.push(measure);
    if (measure.aggregation.kind === 'weighted_avg') {
      withWeights.push(getMeasure(measure.aggregation.weight));
    }
  }
  return [...new Map(withWeights.map((m) => [m.id, m])).values()];
}

function intersect(a: readonly string[], b: readonly string[]): string[] {
  return a.filter((item) => b.includes(item));
}

function formulaOf(definition: MetricDefinition): string {
  if (definition.kind === 'ratio') {
    const base = `${definition.numerator} / ${definition.denominator}`;
    return definition.scale === 1 ? base : `${base} × ${definition.scale}`;
  }
  switch (definition.aggregation.kind) {
    case 'sum':
      return `soma(${definition.storedMetric})`;
    case 'weighted_avg':
      return `media de ${definition.storedMetric} ponderada por ${definition.aggregation.weight}`;
    case 'last':
      return `ultimo valor de ${definition.storedMetric} por conta, somado entre contas`;
  }
}

// Definicao -> como ela aparece no catalogo. Dimensoes de quebra e fontes de
// uma metrica derivada sao a INTERSECAO dos componentes (o peso da media
// ponderada nao entra: ele nao restringe onde a metrica pode ser quebrada).
//
// A intersecao faz trabalho real, e nenhum destes casos tem `if` proprio:
//   `ctr` perde `media_id` — o IG tem impressoes de post, mas nao cliques;
//   `cpa` perde `action_type` — nao ha como ratear `spend` por tipo de acao, o
//   que deixa "fixar no filtro" como unico caminho (exatamente a regra da F2-T3);
//   `roas` fica sem fonte nenhuma, logo indisponivel.
export function resolve(definition: MetricDefinition): ResolvedMetric {
  // Um ratio herda dos dois componentes; uma medida e o proprio componente.
  const parts: readonly MeasureDefinition[] =
    definition.kind === 'ratio'
      ? [getMeasure(definition.numerator), getMeasure(definition.denominator)]
      : [definition];

  // UNIAO para filtrar (o filtro se aplica a quem carrega a chave) e INTERSECAO
  // para quebrar (todo componente precisa carregar, senao o split e indefinido).
  const filterDimensions = [
    ...new Set(parts.flatMap((part) => part.dimensions)),
  ];
  const breakdownDimensions = [
    ...COLUMN_DIMENSIONS,
    ...parts
      .map((part) => part.dimensions)
      .reduce((acc, d) => intersect(acc, d)),
  ];
  const sources = parts
    .map((part) => part.sources)
    .reduce((acc, list) => intersect(acc, list));
  const requiresDimension = [
    ...new Set(parts.flatMap((part) => requirementsOf(part))),
  ];

  return {
    id: definition.id,
    kind: definition.kind,
    label: definition.label,
    description: definition.description,
    unit: definition.unit,
    formula: formulaOf(definition),
    filterDimensions,
    breakdownDimensions,
    requiresDimension,
    sources,
    available: sources.length > 0,
    additive: parts.every((part) => part.additive),
    components: componentsOf(definition).map((measure) => measure.storedMetric),
    note: definition.note,
  };
}

export function listMetrics(): ResolvedMetric[] {
  return DEFINITIONS.map(resolve);
}

export function resolveById(id: string): ResolvedMetric {
  const definition = getDefinition(id);
  if (!definition) {
    throw new UnknownMetricError(id);
  }
  return resolve(definition);
}

export const ALL_DEFINITIONS = DEFINITIONS;
