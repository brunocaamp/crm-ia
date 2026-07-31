// Composicao do dashboard (F2-T9). Modulo PURO — sem React, sem `server-only`:
// a Server Action monta o lote com ele e o client component deriva os mesmos ids
// para achar cada resultado. Puro pelo mesmo motivo dos normalizers dos adapters
// e do metric-plan.ts do backend: e a parte densa em regra, e regra densa pede
// teste sem browser e sem rede.
//
// A F2-T8 recusou de proposito um endpoint com KPIs "pago+organico" fixos —
// quais metricas, em que ordem, e decisao de produto. ESTE arquivo e essa
// decisao.

import type { MetricSourcePair } from './dashboard-types';
import type { ExplainMetricRequest } from './explain-types';

export type ChannelGroup = 'paid' | 'organic';

export interface ChannelSpec {
  /** Igual ao `source` gravado em metric_points (e ao DataSourceProvider da F2-T1). */
  id: string;
  label: string;
  group: ChannelGroup;
  /**
   * Valor de `level` fixado em TODO painel do canal. Cada adapter usa um
   * vocabulario proprio (`account` no Meta/Google/IG, `site` no GSC) e a mesma
   * conta e ingerida em varios niveis: sem fixar, `SUM(spend)` somaria conta +
   * campanha + adset e o numero continuaria plausivel (F2-T7).
   */
  level: string;
  /** Metricas dos KPI cards, na ordem de exibicao. */
  kpis: readonly string[];
  /** Metrica do grafico de serie temporal. */
  series: string;
}

// 🔴 Todo painel fixa `source` E `level`.
//
// Os nomes de metrica se repetem entre pago e organico: `impressions` sai das
// QUATRO fontes e `clicks` de tres (no GSC e clique no resultado de busca, nao
// em anuncio). Um card "Cliques" sem `source` somaria clique pago com organico
// e o total pareceria certo — o mesmo erro que a F2-T7 fechou para
// `level`/`action_type`, um nivel acima. Dai a regra: um painel = um canal.
//
// A tentacao obvia e um card "Investimento total (pago)" sem `source`, que HOJE
// estaria correto (so Meta e Google emitem `spend`). E por depender de "hoje"
// que nao existe: uma quinta fonte paga entraria na soma em silencio.
//
// Sem CPA/CPL aqui: `cpa` exige `action_type` fixado e qual tipo e "lead" varia
// por conta (nota do registro em F2-T7). Chumbar um recriaria a divergencia de
// numeros que aquele card veio fechar.
export const CHANNELS: readonly ChannelSpec[] = [
  {
    id: 'meta_ads',
    label: 'Meta Ads',
    group: 'paid',
    level: 'account',
    kpis: ['spend', 'clicks', 'ctr', 'cpc'],
    series: 'spend',
  },
  {
    id: 'google_ads',
    label: 'Google Ads',
    group: 'paid',
    level: 'account',
    kpis: ['spend', 'clicks', 'ctr', 'cpc'],
    series: 'spend',
  },
  {
    id: 'instagram_insights',
    label: 'Instagram',
    group: 'organic',
    level: 'account',
    kpis: ['reach', 'followers', 'total_interactions'],
    series: 'reach',
  },
  {
    id: 'gsc',
    label: 'Search Console',
    group: 'organic',
    level: 'site',
    kpis: ['clicks', 'impressions', 'position'],
    series: 'clicks',
  },
];

export const CHANNEL_GROUPS: ReadonlyArray<{ id: ChannelGroup; label: string }> = [
  { id: 'paid', label: 'Trafego pago' },
  { id: 'organic', label: 'Trafego organico' },
];

/**
 * Espelha o default de `DASHBOARD_MAX_PANELS` no apps/api (F2-T8). Nao e
 * autoridade — a autoridade e a env do backend — mas e o orcamento de layout
 * desta tela, e um teste falha se a composicao acima passar dele. A UI nunca
 * deve descobrir o teto por um 400 em producao.
 */
export const DASHBOARD_MAX_PANELS = 20;

export type PeriodPreset = '7d' | '28d' | '90d';

export const PERIOD_PRESETS: ReadonlyArray<{
  value: PeriodPreset;
  label: string;
  days: number;
}> = [
  { value: '7d', label: 'Ultimos 7 dias', days: 7 },
  { value: '28d', label: 'Ultimos 28 dias', days: 28 },
  { value: '90d', label: 'Ultimos 90 dias', days: 90 },
];

/** `'all'` = todos os canais (nenhum recorte). */
export type ChannelFilter = string | 'all';

export interface DashboardFilters {
  /**
   * Escopo obrigatorio: sem projeto a consulta pegaria o tenant inteiro, e o
   * vinculo por projeto (project_metric_sources) e justamente o recorte que a
   * F2-T7 criou. Projeto sem vinculo devolve VAZIO, nunca tudo.
   */
  projectId: string;
  period: PeriodPreset;
  channel: ChannelFilter;
  /** Sempre dentro de um canal — ver `accountsForChannel`. */
  accountId: string | null;
  /** Liga o delta vs. periodo anterior (shape `compare` em vez de `value`). */
  compare: boolean;
}

export interface DashboardPanel {
  id: string;
  shape: 'value' | 'timeseries' | 'compare';
  metric: string;
  from: string;
  to: string;
  source: string;
  accountId?: string;
  projectId: string;
  filters: Record<string, string>;
  bucket?: 'day';
}

export interface ResolvedPeriod {
  from: string;
  to: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Janela do periodo, em meia-noite UTC — mesma convencao com que os adapters
 * carimbam o dia (F2-T3/T5/T6). `to` e o inicio de HOJE e a janela e
 * semi-aberta, entao o dia em curso (incompleto na plataforma de origem) fica
 * de fora, igual ao `computeWindow` do scheduler de ETL.
 */
export function resolvePeriod(period: PeriodPreset, now: Date = new Date()): ResolvedPeriod {
  const preset = PERIOD_PRESETS.find((item) => item.value === period) ?? PERIOD_PRESETS[1];
  const to = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return {
    from: new Date(to - preset.days * DAY_MS).toISOString(),
    to: new Date(to).toISOString(),
  };
}

/** Canais que a tela mostra com o filtro atual. */
export function visibleChannels(channel: ChannelFilter): ChannelSpec[] {
  return channel === 'all' ? [...CHANNELS] : CHANNELS.filter((item) => item.id === channel);
}

export function findChannel(channelId: string): ChannelSpec | undefined {
  return CHANNELS.find((item) => item.id === channelId);
}

/**
 * Contas disponiveis para o canal escolhido. Conta e SEMPRE dentro de um canal:
 * `metric_points` e chaveada por (source, account_id) e o mesmo id pode existir
 * em fontes diferentes. Com `channel === 'all'` nao ha resposta unica, entao a
 * lista e vazia (o seletor fica desabilitado).
 */
export function accountsForChannel(
  sources: readonly MetricSourcePair[],
  channel: ChannelFilter,
): string[] {
  if (channel === 'all') {
    return [];
  }
  return [
    ...new Set(sources.filter((pair) => pair.source === channel).map((pair) => pair.accountId)),
  ].sort();
}

export function kpiPanelId(channelId: string, metric: string): string {
  return `${channelId}:kpi:${metric}`;
}

export function seriesPanelId(channelId: string): string {
  return `${channelId}:series`;
}

/**
 * Filtros -> lote de paineis do `POST /dashboards/query`.
 *
 * `previous` nunca e enviado: o periodo anterior e DERIVADO pela API (janela de
 * mesma duracao, `MetricQueryService.previousPeriod`) — assim nao ha como a tela
 * comparar 30 dias com 28 e concluir que o mes foi pior.
 */
export function buildDashboardPanels(
  filters: DashboardFilters,
  now: Date = new Date(),
): DashboardPanel[] {
  const { from, to } = resolvePeriod(filters.period, now);
  const kpiShape = filters.compare ? 'compare' : 'value';
  const panels: DashboardPanel[] = [];

  // Uma conta so faz sentido dentro de um canal. Com `channel === 'all'` o id
  // e ignorado de proposito: aplicar um act_ do Meta aos paineis do GSC nao
  // daria erro, daria VAZIO — o pior resultado possivel, porque parece dado.
  const accountId = filters.channel === 'all' ? null : filters.accountId;

  for (const channel of visibleChannels(filters.channel)) {
    const base = {
      from,
      to,
      source: channel.id,
      projectId: filters.projectId,
      filters: { level: channel.level },
      ...(accountId ? { accountId } : {}),
    };

    for (const metric of channel.kpis) {
      panels.push({
        id: kpiPanelId(channel.id, metric),
        shape: kpiShape,
        metric,
        ...base,
      });
    }

    panels.push({
      id: seriesPanelId(channel.id),
      shape: 'timeseries',
      metric: channel.series,
      bucket: 'day',
      ...base,
    });
  }

  return panels;
}

/**
 * O numero que um KPI mostrou, como veio da API. A janela e os valores nao sao
 * recalculados na hora do clique: entre o lote e o clique o dia pode virar, e
 * `resolvePeriod(new Date())` explicaria OUTRO periodo.
 */
export interface ExplainTarget {
  channelId: string;
  metric: string;
  from: string;
  to: string;
  currentValue: number | null;
  previousValue: number | null;
}

/**
 * Pedido de explicacao (F2-T12) a partir do painel clicado.
 *
 * Irmao de `buildDashboardPanels` e mora ao lado dele de proposito: `source` e
 * `level` sao a mesma decisao. Se o recorte do painel e o da explicacao
 * pudessem divergir, o agente explicaria um numero que nao esta na tela — a
 * falha que a F2-T10 fechou (`MetricRequestService` unico), um nivel acima.
 */
export function buildExplainRequest(
  filters: DashboardFilters,
  target: ExplainTarget,
): ExplainMetricRequest | null {
  const channel = findChannel(target.channelId);
  if (!channel) {
    return null;
  }
  // Mesma regra do lote: conta so vale dentro de um canal.
  const accountId = filters.channel === 'all' ? null : filters.accountId;

  return {
    metric: target.metric,
    from: target.from,
    to: target.to,
    source: channel.id,
    projectId: filters.projectId,
    filters: { level: channel.level },
    ...(accountId ? { accountId } : {}),
    ...(target.currentValue !== null ? { currentValue: target.currentValue } : {}),
    ...(target.previousValue !== null ? { previousValue: target.previousValue } : {}),
  };
}
