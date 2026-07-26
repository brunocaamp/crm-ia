import { Injectable } from '@nestjs/common';
import type {
  AdapterContext,
  MetricPointInput,
  SourceAdapter,
} from '../../adapter.interface';
import {
  isMetaRateLimitError,
  metaGraphBaseUrl,
  toDayRange,
} from '../meta/graph';
import {
  followersPoint,
  INSTAGRAM_LEVELS,
  isInstagramLevel,
  mediaNodes,
  normalizeMediaNode,
  normalizePeriodResponse,
  normalizeSeriesResponse,
  type InstagramInsightsResponse,
  type InstagramLevel,
  type InstagramMediaResponse,
} from './instagram-insights.normalizer';

// O id da fonte no ETL e o MESMO string do DataSourceProvider da F2-T1: e a
// conexao daquele provider que fornece o token deste adapter.
export const INSTAGRAM_SOURCE_ID = 'instagram_insights';

const DAY_MS = 24 * 3600 * 1000;

// Series diarias (period=day, sem metric_type). `follower_count` entra aqui e
// vira `followers_gained` no normalizer — e ganho do dia, nao total.
const DEFAULT_SERIES_METRICS = [
  'reach',
  'impressions',
  'profile_views',
  'follower_count',
];

// Agregados do periodo (metric_type=total_value): o Graph devolve UM numero para
// a janela pedida, entao o adapter pede um dia por vez.
const DEFAULT_PERIOD_METRICS = [
  'accounts_engaged',
  'total_interactions',
  'likes',
  'comments',
  'saves',
  'shares',
];

// Lifetime por post, embutido na listagem via field expansion.
const DEFAULT_MEDIA_METRICS = [
  'reach',
  'total_interactions',
  'likes',
  'comments',
  'saves',
  'shares',
];

// 6h. Bem acima do default do nucleo (5min) DE PROPOSITO — ver a nota de
// rate-limit na classe.
const DEFAULT_CACHE_TTL_SECONDS = 6 * 3600;
const DEFAULT_MEDIA_PAGE_LIMIT = 50;
const DEFAULT_MAX_MEDIA_PAGES = 4;
// O proprio Graph limita a janela de insights a ~30 dias; o teto tambem impede
// que uma janela absurda vire uma chamada por dia contra a cota.
const DEFAULT_MAX_PERIOD_DAYS = 31;
// Ate quando faz sentido gravar o total de seguidores (gauge "agora").
const FOLLOWERS_MAX_WINDOW_AGE_MS = 2 * DAY_MS;

// Erro de uso do adapter (janela/conta invalida). Nome proprio: o runner o
// classifica como motivo NOSSO e o expoe sanitizado no job.
export class InstagramAdapterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InstagramAdapterError';
  }
}

// Env ausente = lista default; env VAZIA = grupo DESLIGADO. A diferenca e
// deliberada: desligar um grupo de metricas e uma alavanca legitima de cota
// (deixar de puxar os agregados corta uma chamada por dia da janela), entao
// `INSTAGRAM_PERIOD_METRICS=` precisa significar "nao puxe", nao "puxe o
// default". `INSTAGRAM_LEVELS` segue a regra oposta (vazio = todos), porque
// nenhum nivel deixaria a fonte sem fazer nada — isso e typo, nao escolha.
function listEnv(name: string, fallback: readonly string[]): string[] {
  const raw = process.env[name];
  if (raw === undefined) {
    return [...fallback];
  }
  return raw
    .split(',')
    .map((value) => value.trim())
    .filter((value) => value !== '');
}

function positiveEnv(name: string, fallback: number, max: number): number {
  const value = Number(process.env[name] ?? '');
  if (!Number.isFinite(value) || value <= 0) {
    return fallback;
  }
  return Math.min(Math.floor(value), max);
}

function configuredLevels(): InstagramLevel[] {
  const raw = process.env.INSTAGRAM_LEVELS;
  if (!raw) {
    return [...INSTAGRAM_LEVELS];
  }
  const levels = raw
    .split(',')
    .map((value) => value.trim())
    .filter(isInstagramLevel);
  return levels.length > 0 ? levels : [...INSTAGRAM_LEVELS];
}

// 🔒 O `accountId` do job vem de DTO de usuario e entra no CAMINHO da URL. Sem
// validacao estrita, um id forjado sairia chamando outro no do Graph com o token
// do tenant. O ig-user-id e um inteiro longo — nada alem de digitos passa.
export function normalizeInstagramUserId(raw: string): string {
  const trimmed = raw.trim();
  if (!/^\d{1,25}$/.test(trimmed)) {
    throw new InstagramAdapterError(
      'ig-user-id invalido (esperado so digitos)',
    );
  }
  return trimmed;
}

function unixSeconds(date: Date): number {
  return Math.floor(date.getTime() / 1000);
}

// Dias (meia-noite UTC) cobertos por [start, end). E a lista que vira uma
// chamada cada nas metricas de periodo.
export function daysInWindow(
  window: { start: Date; end: Date },
  maxDays: number,
): Date[] {
  const first = Math.floor(window.start.getTime() / DAY_MS) * DAY_MS;
  const last = Math.floor((window.end.getTime() - 1) / DAY_MS) * DAY_MS;
  const days: Date[] = [];
  for (let day = first; day <= last; day += DAY_MS) {
    days.push(new Date(day));
  }
  // Janela grande demais: fica com os dias MAIS RECENTES (os que alguem esta
  // olhando) em vez de gastar a cota no comeco do intervalo.
  return days.length > maxDays ? days.slice(days.length - maxDays) : days;
}

// Adapter do Instagram organico (F2-T5) — terceira fonte real, e a primeira que
// nao e de midia paga.
//
// A restricao que molda TODO este arquivo e o limite do Graph para endpoints de
// conteudo do IG: `4800 × impressoes` chamadas por 24h. O limite escala com a
// audiencia, entao quem corre risco nao e a conta grande — e a conta NOVA ou
// parada, cujo orcamento e quase zero. Daqui saem as tres decisoes:
//
//   1. FIELD EXPANSION na listagem de midia (`insights.metric(...)`): as
//      metricas dos posts vem DENTRO da listagem, 1 chamada por pagina em vez de
//      1 + N (uma por post). E a unica decisao que muda a ordem de grandeza.
//   2. CACHE AGRESSIVO (6h por default) via `cacheTtlSeconds` — janela fechada
//      nao muda, entao reprocessar o mesmo dia custa ZERO chamada.
//   3. TETOS: paginas de midia, dias de metrica de periodo e niveis desligaveis.
//
// Custo por rodada ~= 3 + D + M chamadas (D = dias da janela, M = paginas de
// midia) — CONSTANTE, nao proporcional ao tamanho da conta.
//
// 100% read-only: nao existe uma unica escrita neste arquivo.
@Injectable()
export class InstagramSourceAdapter implements SourceAdapter {
  readonly id = INSTAGRAM_SOURCE_ID;
  readonly displayName = 'Instagram Insights (organico)';

  normalizeAccountId(raw: string): string {
    return normalizeInstagramUserId(raw);
  }

  async fetch(context: AdapterContext): Promise<MetricPointInput[]> {
    if (context.window.granularity !== 'day') {
      // Os insights de conta sao diarios (period=day) e os de post sao lifetime.
      // Nao existe granularidade horaria real a ingerir.
      throw new InstagramAdapterError(
        'Instagram so ingere granularidade "day" (os insights sao diarios)',
      );
    }

    const igUserId = normalizeInstagramUserId(context.accountId);
    const range = toDayRange(context.window);
    if (range === null) {
      throw new InstagramAdapterError('janela vazia');
    }
    // O token so e pedido depois da validacao: janela/conta erradas nao chegam a
    // tocar o cofre. Escopado ao tenant do job por construcao.
    const accessToken =
      await context.credentials.accessToken('instagram_insights');
    const headers = { Authorization: `Bearer ${accessToken}` };

    const points: MetricPointInput[] = [];
    for (const level of configuredLevels()) {
      if (level === 'account') {
        points.push(...(await this.fetchAccount(context, igUserId, headers)));
      } else {
        points.push(...(await this.fetchMedia(context, igUserId, headers)));
      }
    }

    context.logger.log(
      `${this.id}: ${points.length} pontos de ${igUserId} (${range.since}..${range.until})`,
    );
    return points;
  }

  private cacheTtlSeconds(): number {
    return positiveEnv(
      'INSTAGRAM_CACHE_TTL_SECONDS',
      DEFAULT_CACHE_TTL_SECONDS,
      7 * 24 * 3600,
    );
  }

  private async fetchAccount(
    context: AdapterContext,
    igUserId: string,
    headers: Record<string, string>,
  ): Promise<MetricPointInput[]> {
    const url = `${metaGraphBaseUrl()}/${igUserId}/insights`;
    const window = context.window;
    const points: MetricPointInput[] = [];

    // FORMATO 1 — series diarias: uma chamada cobre a janela inteira.
    const seriesMetrics = listEnv(
      'INSTAGRAM_SERIES_METRICS',
      DEFAULT_SERIES_METRICS,
    );
    if (seriesMetrics.length > 0) {
      const response = await this.request<InstagramInsightsResponse>(context, {
        url,
        headers,
        params: {
          metric: seriesMetrics.join(','),
          period: 'day',
          since: unixSeconds(window.start),
          until: unixSeconds(window.end),
        },
      });
      points.push(...normalizeSeriesResponse(response));
    }

    // FORMATO 2 — agregados: o Graph devolve UM numero para a janela pedida, sem
    // `end_time`. Para virar serie diaria, e uma chamada por dia — o teto de
    // dias existe justamente porque isso escala com a janela.
    const periodMetrics = listEnv(
      'INSTAGRAM_PERIOD_METRICS',
      DEFAULT_PERIOD_METRICS,
    );
    if (periodMetrics.length > 0) {
      const maxDays = positiveEnv(
        'INSTAGRAM_MAX_PERIOD_DAYS',
        DEFAULT_MAX_PERIOD_DAYS,
        90,
      );
      const days = daysInWindow(window, maxDays);
      for (const day of days) {
        const response = await this.request<InstagramInsightsResponse>(
          context,
          {
            url,
            headers,
            params: {
              metric: periodMetrics.join(','),
              metric_type: 'total_value',
              period: 'day',
              since: unixSeconds(day),
              until: unixSeconds(new Date(day.getTime() + DAY_MS)),
            },
          },
        );
        points.push(...normalizePeriodResponse(response, day));
      }
    }

    const followers = await this.fetchFollowers(context, igUserId, headers);
    points.push(...followers);
    return points;
  }

  // Total de seguidores: gauge de AGORA, sem data associada.
  //
  // So e gravado quando a janela termina no passado recente. Num backfill de
  // marco, carimbar o total de hoje na data de marco nao seria uma aproximacao —
  // seria inventar historico que nunca existiu.
  private async fetchFollowers(
    context: AdapterContext,
    igUserId: string,
    headers: Record<string, string>,
  ): Promise<MetricPointInput[]> {
    const window = context.window;
    const age = Date.now() - window.end.getTime();
    if (age > FOLLOWERS_MAX_WINDOW_AGE_MS) {
      return [];
    }
    const response = await this.request<{ followers_count?: unknown }>(
      context,
      {
        url: `${metaGraphBaseUrl()}/${igUserId}`,
        headers,
        params: { fields: 'followers_count' },
      },
    );
    // Ultimo dia COMPLETO da janela.
    const day = new Date(
      Math.floor((window.end.getTime() - 1) / DAY_MS) * DAY_MS,
    );
    const point = followersPoint(response, day);
    return point ? [point] : [];
  }

  private async fetchMedia(
    context: AdapterContext,
    igUserId: string,
    headers: Record<string, string>,
  ): Promise<MetricPointInput[]> {
    const mediaMetrics = listEnv(
      'INSTAGRAM_MEDIA_METRICS',
      DEFAULT_MEDIA_METRICS,
    );
    if (mediaMetrics.length === 0) {
      return [];
    }
    const url = `${metaGraphBaseUrl()}/${igUserId}/media`;
    const pageLimit = positiveEnv(
      'INSTAGRAM_MEDIA_PAGE_LIMIT',
      DEFAULT_MEDIA_PAGE_LIMIT,
      100,
    );
    const maxPages = positiveEnv(
      'INSTAGRAM_MAX_MEDIA_PAGES',
      DEFAULT_MAX_MEDIA_PAGES,
      50,
    );
    // 🔒 FIELD EXPANSION: `insights.metric(...)` traz as metricas de cada post
    // DENTRO da listagem. Sem isto seria 1 + N chamadas por pagina (uma por
    // post), que e exatamente como se estoura o limite de 4800 × impressoes numa
    // conta pequena. Nenhum campo de NOME/legenda: nao vira dimensao (ver o
    // normalizer), entao nem se pede.
    const fields = `id,timestamp,insights.metric(${mediaMetrics.join(',')})`;

    const points: MetricPointInput[] = [];
    let after: string | undefined;
    let skipped = 0;
    let pages = 0;
    let truncated = false;

    while (pages < maxPages) {
      const response = await this.request<InstagramMediaResponse>(context, {
        url,
        headers,
        params: {
          fields,
          since: unixSeconds(context.window.start),
          until: unixSeconds(context.window.end),
          limit: pageLimit,
          after,
        },
      });
      pages += 1;

      const nodes = mediaNodes(response);
      for (const node of nodes) {
        const nodePoints = normalizeMediaNode(node);
        if (nodePoints.length === 0) {
          skipped += 1;
          continue;
        }
        points.push(...nodePoints);
      }

      // 🔒 A existencia de `paging.next` diz que ha mais pagina, mas a URL dela
      // NUNCA e seguida: e uma URL escolhida por um terceiro, e segui-la com o
      // token do tenant no header e SSRF de manual (mesma regra da F2-T3).
      const nextCursor =
        response.paging?.next !== undefined
          ? typeof response.paging.cursors?.after === 'string'
            ? response.paging.cursors.after
            : undefined
          : undefined;
      if (nodes.length === 0 || nextCursor === undefined) {
        break;
      }
      if (pages >= maxPages) {
        truncated = true;
        break;
      }
      after = nextCursor;
    }

    if (skipped > 0) {
      // Nao e catch silencioso: o post caiu, e o log diz quantos e por quê.
      context.logger.warn(
        `${this.id}: ${skipped} post(s) ignorado(s) (sem id, sem timestamp ou sem insights)`,
      );
    }
    if (truncated) {
      context.logger.warn(
        `${this.id}: teto de ${maxPages} paginas de midia atingido — janela INCOMPLETA (aumente INSTAGRAM_MAX_MEDIA_PAGES ou reduza a janela)`,
      );
    }
    return points;
  }

  // Todas as chamadas passam por aqui: mesmo cache longo, mesmo tratamento de
  // rate-limit, mesmo header de autorizacao.
  private request<T>(
    context: AdapterContext,
    options: {
      url: string;
      headers: Record<string, string>;
      params: Record<string, string | number | boolean | undefined>;
    },
  ): Promise<T> {
    return context.http.request<T>({
      source: this.id,
      tenantId: context.tenantId,
      url: options.url,
      params: options.params,
      // 🔒 Token no header, JAMAIS em query string: fica fora da URL (que
      // aparece em log de erro de axios), fora do `params` e portanto fora da
      // chave de cache — rotacionar o token nao invalida o cache.
      headers: options.headers,
      // O Meta manda rate-limit em HTTP 400/403 com codigo no corpo, nao em 429.
      retryableBody: isMetaRateLimitError,
      cacheTtlSeconds: this.cacheTtlSeconds(),
    });
  }
}
