import { Injectable } from '@nestjs/common';
import type {
  AdapterContext,
  MetricPointInput,
  SourceAdapter,
} from '../../adapter.interface';
import {
  insightsRows,
  isMetaLevel,
  META_LEVELS,
  normalizeInsightsRow,
  type MetaInsightsResponse,
  type MetaLevel,
} from './meta-insights.normalizer';

// O id da fonte no ETL e o MESMO string do DataSourceProvider da F2-T1: e a
// conexao daquele provider que fornece o token deste adapter.
export const META_ADS_SOURCE_ID = 'meta_ads';

const DEFAULT_GRAPH_BASE_URL = 'https://graph.facebook.com/v21.0';
const DEFAULT_PAGE_LIMIT = 100;
const DEFAULT_MAX_PAGES = 20;

// Metricas escalares + as listas de acao. Nenhum campo `*_name`: nome nao vira
// dimensao (ver a nota de idempotencia no normalizer), entao nem pedimos —
// payload menor e menos cota de BUC queimada por chamada.
const BASE_FIELDS = [
  'spend',
  'impressions',
  'clicks',
  'ctr',
  'cpc',
  'cpm',
  'actions',
  'cost_per_action_type',
  'date_start',
] as const;

const LEVEL_FIELDS: Record<MetaLevel, readonly string[]> = {
  account: [],
  campaign: ['campaign_id'],
  adset: ['campaign_id', 'adset_id'],
  ad: ['campaign_id', 'adset_id', 'ad_id'],
};

// Allowlist default de acoes que viram ponto. Cobre os eventos que um time de
// trafego realmente acompanha; ampliar e mudar env, nao codigo.
const DEFAULT_CONVERSION_ACTIONS = [
  'lead',
  'purchase',
  'complete_registration',
  'add_to_cart',
  'initiate_checkout',
  'landing_page_view',
  'offsite_conversion.fb_pixel_lead',
  'offsite_conversion.fb_pixel_purchase',
  'offsite_conversion.fb_pixel_complete_registration',
  'onsite_conversion.lead_grouped',
];

// Codigos com que o Meta responde "voce estourou a cota" — em HTTP 400/403, nao
// 429. Sem reconhece-los, o EtlHttpClient trataria espera como falha definitiva
// e o job morreria por impaciencia.
//   4     limite do app        17    limite do usuario
//   32    limite da pagina     613   limite custom (Marketing API)
//   80000..80014               limites por Business Use Case (inclui Insights)
const RATE_LIMIT_CODES = new Set([4, 17, 32, 613]);
const BUC_CODE_MIN = 80000;
const BUC_CODE_MAX = 80014;

// Erro de uso do adapter (janela/conta invalida). Nome proprio: o runner o
// classifica como motivo NOSSO e o expoe sanitizado no job.
export class MetaAdsAdapterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MetaAdsAdapterError';
  }
}

function graphBaseUrl(): string {
  return process.env.META_GRAPH_BASE_URL ?? DEFAULT_GRAPH_BASE_URL;
}

function configuredLevels(): MetaLevel[] {
  const raw = process.env.META_ADS_LEVELS;
  if (!raw) {
    return [...META_LEVELS];
  }
  const levels = raw
    .split(',')
    .map((value) => value.trim())
    .filter(isMetaLevel);
  return levels.length > 0 ? levels : [...META_LEVELS];
}

function positiveEnv(name: string, fallback: number, max: number): number {
  const value = Number(process.env[name] ?? '');
  if (!Number.isFinite(value) || value <= 0) {
    return fallback;
  }
  return Math.min(Math.floor(value), max);
}

function conversionActions(): ReadonlySet<string> {
  const raw = process.env.META_ADS_CONVERSION_ACTIONS;
  const list = raw
    ? raw
        .split(',')
        .map((value) => value.trim())
        .filter((value) => value !== '')
    : DEFAULT_CONVERSION_ACTIONS;
  return new Set(list.length > 0 ? list : DEFAULT_CONVERSION_ACTIONS);
}

// 🔒 O `accountId` do job vem de DTO de usuario e entra no CAMINHO da URL. Sem
// validacao estrita, um `../../me` sairia chamando outro endpoint do Graph com
// o token do tenant. Aceita "act_123" e "123" (o Meta devolve o id sem prefixo
// em varias APIs) e recusa qualquer outra coisa.
export function normalizeAdAccountId(raw: string): string {
  const trimmed = raw.trim();
  const withPrefix = /^\d+$/.test(trimmed) ? `act_${trimmed}` : trimmed;
  if (!/^act_\d+$/.test(withPrefix)) {
    throw new MetaAdsAdapterError(
      'ad account id invalido (esperado "act_<numero>" ou "<numero>")',
    );
  }
  return withPrefix;
}

// [start, end) da janela -> time_range do Meta, que e INCLUSIVO nos dois lados.
export function toTimeRange(window: { start: Date; end: Date }): {
  since: string;
  until: string;
} {
  const lastMs = window.end.getTime() - 1;
  if (lastMs < window.start.getTime()) {
    throw new MetaAdsAdapterError('janela vazia');
  }
  return {
    since: window.start.toISOString().slice(0, 10),
    until: new Date(lastMs).toISOString().slice(0, 10),
  };
}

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

// Adapter do Meta Ads (F2-T3) — o primeiro adapter REAL sobre o framework da
// F2-T2. Repare no que ele NAO faz, de novo: nao trata 429, nao calcula
// backoff, nao guarda cache, nao decripta token, nao conhece Postgres nem
// idempotencia. Ele descreve QUAIS chamadas quer e como ler a resposta.
//
// 100% read-only: nao existe uma unica escrita no Meta neste arquivo.
@Injectable()
export class MetaAdsSourceAdapter implements SourceAdapter {
  readonly id = META_ADS_SOURCE_ID;
  readonly displayName = 'Meta Ads (trafego pago)';

  // Canoniza no ENFILEIRAMENTO: "123" e "act_123" sao a mesma conta, e sem isto
  // seriam duas series com os mesmos numeros. Tambem antecipa a validacao — o
  // usuario recebe 400 na hora, nao um job `failed` minutos depois.
  normalizeAccountId(raw: string): string {
    return normalizeAdAccountId(raw);
  }

  async fetch(context: AdapterContext): Promise<MetricPointInput[]> {
    if (context.window.granularity !== 'day') {
      // O Insights e diario (time_increment=1). O breakdown "horario" do Meta e
      // uma faixa agregada da timezone do anunciante, nao um instante — gravar
      // aquilo como timestamp seria mentira na serie temporal.
      throw new MetaAdsAdapterError(
        'Meta Ads so ingere granularidade "day" (a API de Insights e diaria)',
      );
    }

    const account = normalizeAdAccountId(context.accountId);
    const timeRange = toTimeRange(context.window);
    // O token so e pedido depois da validacao: janela/conta erradas nao chegam
    // a tocar o cofre. Escopado ao tenant do job por construcao.
    const accessToken = await context.credentials.accessToken('meta_ads');
    const actions = conversionActions();

    const points: MetricPointInput[] = [];
    for (const level of configuredLevels()) {
      points.push(
        ...(await this.fetchLevel(
          context,
          { account, accessToken, timeRange },
          level,
          actions,
        )),
      );
    }

    context.logger.log(
      `${this.id}: ${points.length} pontos de ${account} (${timeRange.since}..${timeRange.until})`,
    );
    return points;
  }

  private async fetchLevel(
    context: AdapterContext,
    request: {
      account: string;
      accessToken: string;
      timeRange: { since: string; until: string };
    },
    level: MetaLevel,
    actions: ReadonlySet<string>,
  ): Promise<MetricPointInput[]> {
    const url = `${graphBaseUrl()}/${request.account}/insights`;
    const fields = [...BASE_FIELDS, ...LEVEL_FIELDS[level]].join(',');
    const pageLimit = positiveEnv(
      'META_ADS_PAGE_LIMIT',
      DEFAULT_PAGE_LIMIT,
      500,
    );
    const maxPages = positiveEnv('META_ADS_MAX_PAGES', DEFAULT_MAX_PAGES, 200);

    const points: MetricPointInput[] = [];
    let after: string | undefined;
    let skipped = 0;
    let pages = 0;
    let truncated = false;

    while (pages < maxPages) {
      const response = await context.http.request<MetaInsightsResponse>({
        source: this.id,
        tenantId: context.tenantId,
        url,
        params: {
          level,
          // FIELD SELECTION: so o que vira ponto. Pedir tudo custaria cota de
          // BUC por campo e traria nome (que nao ingerimos de proposito).
          fields,
          time_range: JSON.stringify(request.timeRange),
          time_increment: 1,
          limit: pageLimit,
          after,
        },
        // 🔒 Token no header, JAMAIS em query string: fica fora da URL (que
        // aparece em log de erro de axios), fora do `params` e portanto fora da
        // chave de cache — rotacionar o token nao invalida o cache.
        headers: { Authorization: `Bearer ${request.accessToken}` },
        retryableBody: isMetaRateLimitError,
      });
      pages += 1;

      const rows = insightsRows(response);
      for (const row of rows) {
        const rowPoints = normalizeInsightsRow(row, level, actions);
        if (rowPoints.length === 0) {
          skipped += 1;
          continue;
        }
        points.push(...rowPoints);
      }

      // 🔒 A existencia de `paging.next` diz que ha mais pagina, mas a URL dela
      // NUNCA e seguida: e uma URL escolhida por um terceiro, e segui-la com o
      // token do tenant no header e SSRF de manual. Reconstruimos a chamada com
      // o cursor `after`, sempre contra a nossa base.
      const nextCursor =
        response.paging?.next !== undefined
          ? typeof response.paging.cursors?.after === 'string'
            ? response.paging.cursors.after
            : undefined
          : undefined;
      if (rows.length === 0 || nextCursor === undefined) {
        break;
      }
      if (pages >= maxPages) {
        // Ainda havia pagina, mas o teto chegou: a janela sai INCOMPLETA e o
        // log precisa dizer isso (reprocessar e barato, mas so se alguem sabe).
        truncated = true;
        break;
      }
      after = nextCursor;
    }

    if (skipped > 0) {
      // Nao e catch silencioso: a linha caiu, e o log diz quantas e por quê.
      context.logger.warn(
        `${this.id}: ${skipped} linha(s) de ${level} ignorada(s) (sem date_start ou sem id do nivel)`,
      );
    }
    if (truncated) {
      context.logger.warn(
        `${this.id}: teto de ${maxPages} paginas atingido em ${level} — janela INCOMPLETA (aumente META_ADS_MAX_PAGES ou reduza a janela)`,
      );
    }
    return points;
  }
}
