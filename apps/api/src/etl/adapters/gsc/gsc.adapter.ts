import { Injectable } from '@nestjs/common';
import type {
  AdapterContext,
  MetricPointInput,
  SourceAdapter,
} from '../../adapter.interface';
import { listEnv, positiveEnv } from '../../adapter-env';
import { OperationBudgetService } from '../../operation-budget.service';
import { parseGoogleRetryDelaySeconds } from '../google/quota';
import {
  GSC_LEVELS,
  isGscLevel,
  LEVEL_DIMENSIONS,
  normalizeRow,
  searchRows,
  type GscLevel,
  type GscQueryResponse,
} from './gsc.normalizer';

// O id da fonte no ETL e o MESMO string do DataSourceProvider da F2-T1: e a
// conexao daquele provider que fornece o token deste adapter.
export const GSC_SOURCE_ID = 'gsc';

const DAY_MS = 24 * 3600 * 1000;

const DEFAULT_BASE_URL = 'https://searchconsole.googleapis.com/webmasters/v3';
// Quantos dias ANTES da janela pedida tambem sao puxados. Ver a nota de
// defasagem na classe — este numero e o coracao do card.
const DEFAULT_LOOKBACK_DAYS = 5;
const DEFAULT_PAGE_SIZE = 1000;
const MAX_PAGE_SIZE = 25000;
const DEFAULT_MAX_ROWS = 5000;
const DEFAULT_MAX_PAGES = 5;
const DEFAULT_CACHE_TTL_SECONDS = 6 * 3600;
// A cota do Search Console e alta (milhares de consultas por dia por site), bem
// diferente do developer token do Google Ads: por isso o contador vem
// DESLIGADO por padrao. Quem operar varios sites num projeto so pode ligar.
const DEFAULT_DAILY_BUDGET = 0;

const DATA_STATES = ['final', 'all'] as const;
type DataState = (typeof DATA_STATES)[number];

// Erro de uso do adapter (janela/propriedade invalida, orcamento estourado).
// Nome proprio: o runner o classifica como motivo NOSSO e o expoe sanitizado.
export class GscAdapterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GscAdapterError';
  }
}

function baseUrl(): string {
  return process.env.GSC_BASE_URL ?? DEFAULT_BASE_URL;
}

function configuredLevels(): GscLevel[] {
  const levels = listEnv('GSC_DIMENSION_SETS', GSC_LEVELS).filter(isGscLevel);
  return levels.length > 0 ? levels : [...GSC_LEVELS];
}

// `final` = so dado que o GSC ja fechou (default). `all` inclui o dia parcial —
// util para dashboard fresco, e seguro aqui porque a ingestao e idempotente: as
// rodadas seguintes corrigem o numero pelo ON CONFLICT. E uma escolha
// consciente, nao um default silencioso.
function dataState(): DataState {
  const raw = (process.env.GSC_DATA_STATE ?? '').trim().toLowerCase();
  return (DATA_STATES as readonly string[]).includes(raw)
    ? (raw as DataState)
    : 'final';
}

function dailyBudget(): number {
  const raw = process.env.GSC_DAILY_OPERATIONS_BUDGET;
  if (raw === undefined || raw.trim() === '') {
    return DEFAULT_DAILY_BUDGET;
  }
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : DEFAULT_DAILY_BUDGET;
}

// 🔒 O `accountId` vem de DTO de usuario e entra no CAMINHO da URL. O GSC aceita
// duas formas de propriedade, e so essas duas passam:
//   - dominio:     `sc-domain:exemplo.com.br`
//   - prefixo URL: `https://exemplo.com.br/loja/`
//
// A forma de prefixo e RECONSTRUIDA a partir de `URL` (origin + pathname), o que
// derruba query string, fragmento e credencial embutida (`https://user:pass@...`)
// antes que qualquer coisa disso chegue perto da requisicao. A barra final e
// normalizada porque o GSC identifica a propriedade pela string exata — sem
// isso, a mesma propriedade escrita de duas formas viraria duas series.
export function normalizeSiteUrl(raw: string): string {
  const trimmed = raw.trim();

  if (trimmed.toLowerCase().startsWith('sc-domain:')) {
    const host = trimmed.slice('sc-domain:'.length).toLowerCase();
    if (
      !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(
        host,
      )
    ) {
      throw new GscAdapterError(
        'propriedade de dominio invalida (esperado "sc-domain:exemplo.com")',
      );
    }
    return `sc-domain:${host}`;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new GscAdapterError(
      'propriedade invalida (esperado "sc-domain:exemplo.com" ou "https://exemplo.com/")',
    );
  }
  if (
    (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.hostname === ''
  ) {
    throw new GscAdapterError('propriedade de prefixo URL invalida');
  }
  const path = parsed.pathname.endsWith('/')
    ? parsed.pathname
    : `${parsed.pathname}/`;
  return `${parsed.origin}${path}`;
}

function isoDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function floorDay(ms: number): number {
  return Math.floor(ms / DAY_MS) * DAY_MS;
}

// Janela REALMENTE pedida ao GSC: a do job, recuada em `lookbackDays`. Ver a
// nota de defasagem na classe.
export function effectiveRange(
  window: { start: Date; end: Date },
  lookbackDays: number,
): { startDate: string; endDate: string } {
  const lastMs = window.end.getTime() - 1;
  if (lastMs < window.start.getTime()) {
    throw new GscAdapterError('janela vazia');
  }
  return {
    startDate: isoDay(window.start.getTime() - lookbackDays * DAY_MS),
    endDate: isoDay(lastMs),
  };
}

// Dias da janela do JOB (nao da expandida) que nao vieram em nenhum ponto.
export function missingDays(
  window: { start: Date; end: Date },
  points: readonly MetricPointInput[],
): string[] {
  const covered = new Set(points.map((point) => point.ts.getTime()));
  const missing: string[] = [];
  for (
    let day = floorDay(window.start.getTime());
    day < window.end.getTime();
    day += DAY_MS
  ) {
    if (!covered.has(day)) {
      missing.push(isoDay(day));
    }
  }
  return missing;
}

// Adapter do Google Search Console (F2-T6) — quarta fonte real, e a que fecha os
// quatro providers abertos na F2-T1.
//
// O problema que molda este arquivo NAO e cota nem formato: e DEFASAGEM. O GSC
// so fecha os dados de um dia alguns dias depois. Uma janela pedida hoje para
// ontem volta VAZIA, o job termina "com sucesso" e aquele dia fica com um BURACO
// que ninguem volta para preencher.
//
// A resposta e o adapter PUXAR MAIS DO QUE A JANELA PEDE: ele recua o inicio em
// `GSC_LOOKBACK_DAYS`, entao todo dia que voltou incompleto na rodada anterior e
// re-puxado agora, ja fechado, e o ON CONFLICT DO UPDATE da ingestao ATUALIZA em
// vez de duplicar. Isso poe o conhecimento sobre a defasagem no adapter — que e
// quem conhece o GSC — e nao na configuracao de agendamento: com
// `lookbackPeriods=1` o buraco seria permanente, e ninguem lembraria disso na
// hora de matricular uma fonte.
//
// ⚠️ Os pontos sao datados pela chave `date` da LINHA, nunca pela janela. Puxar
// dias a mais nao desloca nada: so preenche.
//
// 100% read-only: nao existe uma unica escrita neste arquivo.
@Injectable()
export class GscSourceAdapter implements SourceAdapter {
  readonly id = GSC_SOURCE_ID;
  readonly displayName = 'Google Search Console (busca organica)';

  constructor(private readonly budget: OperationBudgetService) {}

  normalizeAccountId(raw: string): string {
    return normalizeSiteUrl(raw);
  }

  async fetch(context: AdapterContext): Promise<MetricPointInput[]> {
    if (context.window.granularity !== 'day') {
      // O Search Analytics quebra o tempo por `date` — nao ha granularidade
      // horaria a ingerir.
      throw new GscAdapterError(
        'GSC so ingere granularidade "day" (o Search Analytics e diario)',
      );
    }

    const site = normalizeSiteUrl(context.accountId);
    const lookbackDays = positiveEnv(
      'GSC_LOOKBACK_DAYS',
      DEFAULT_LOOKBACK_DAYS,
      90,
    );
    const range = effectiveRange(context.window, lookbackDays);
    // O token so e pedido depois da validacao: janela/propriedade erradas nao
    // chegam a tocar o cofre. Escopado ao tenant do job por construcao.
    const accessToken = await context.credentials.accessToken('gsc');

    // 🔒 A propriedade e encodada: `https://site/` e `sc-domain:x` viram um unico
    // segmento de path, nunca varios.
    const url = `${baseUrl()}/sites/${encodeURIComponent(site)}/searchAnalytics/query`;
    const headers = { Authorization: `Bearer ${accessToken}` };

    const points: MetricPointInput[] = [];
    for (const level of configuredLevels()) {
      points.push(
        ...(await this.fetchLevel(context, { url, headers, range }, level)),
      );
    }

    // Defasagem visivel no log: sem isto, um dia sem dado parece coleta vazia ou
    // bug. Com isto, o operador ve o motivo e sabe que a proxima rodada preenche.
    const missing = missingDays(context.window, points);
    if (missing.length > 0) {
      context.logger.warn(
        `${this.id}: ${site} sem dado em ${missing.join(', ')} — provavel defasagem do GSC (o dado fecha alguns dias depois); a proxima rodada re-puxa e preenche`,
      );
    }

    context.logger.log(
      `${this.id}: ${points.length} pontos de ${site} (${range.startDate}..${range.endDate}, lookback ${lookbackDays}d)`,
    );
    return points;
  }

  private async fetchLevel(
    context: AdapterContext,
    request: {
      url: string;
      headers: Record<string, string>;
      range: { startDate: string; endDate: string };
    },
    level: GscLevel,
  ): Promise<MetricPointInput[]> {
    const pageSize = positiveEnv(
      'GSC_PAGE_SIZE',
      DEFAULT_PAGE_SIZE,
      MAX_PAGE_SIZE,
    );
    const maxRows = positiveEnv('GSC_MAX_ROWS', DEFAULT_MAX_ROWS, 100000);
    const maxPages = positiveEnv('GSC_MAX_PAGES', DEFAULT_MAX_PAGES, 50);
    const budget = dailyBudget();
    const cacheTtlSeconds = positiveEnv(
      'GSC_CACHE_TTL_SECONDS',
      DEFAULT_CACHE_TTL_SECONDS,
      7 * 24 * 3600,
    );

    const points: MetricPointInput[] = [];
    let startRow = 0;
    let collected = 0;
    let skipped = 0;
    let pages = 0;
    let truncated = false;

    while (pages < maxPages && collected < maxRows) {
      if (!(await this.budget.consume(this.id, budget))) {
        throw new GscAdapterError(
          `orcamento diario de ${budget} consultas do Search Console esgotado`,
        );
      }

      const rowLimit = Math.min(pageSize, maxRows - collected);
      const response = await context.http.request<GscQueryResponse>({
        source: this.id,
        tenantId: context.tenantId,
        url: request.url,
        method: 'POST',
        data: {
          startDate: request.range.startDate,
          endDate: request.range.endDate,
          dimensions: LEVEL_DIMENSIONS[level],
          rowLimit,
          startRow,
          dataState: dataState(),
        },
        // 🔒 Token no header, nunca no corpo ou na query: fica fora da chave de
        // cache, entao rotacionar o token nao invalida o cache.
        headers: request.headers,
        // O Google manda 429 SEM `Retry-After`: o tempo de espera vem dentro do
        // erro de cota (google.rpc.RetryInfo).
        retryDelayFromBody: parseGoogleRetryDelaySeconds,
        // Cache longo: janela fechada nao muda, e aqui reprocessar e o modo
        // NORMAL de operar (e o que preenche a defasagem).
        cacheTtlSeconds,
      });
      pages += 1;

      const rows = searchRows(response);
      for (const row of rows) {
        const rowPoints = normalizeRow(row, level);
        if (rowPoints.length === 0) {
          skipped += 1;
          continue;
        }
        points.push(...rowPoints);
      }
      collected += rows.length;

      // Pagina incompleta = acabou. O GSC nao devolve cursor: a paginacao e por
      // deslocamento (`startRow`).
      if (rows.length < rowLimit) {
        break;
      }
      startRow += rows.length;
      if (collected >= maxRows || pages >= maxPages) {
        truncated = true;
        break;
      }
    }

    if (skipped > 0) {
      // Nao e catch silencioso: a linha caiu, e o log diz quantas e por quê.
      context.logger.warn(
        `${this.id}: ${skipped} linha(s) de ${level} ignorada(s) (keys fora do formato do nivel ou sem data)`,
      );
    }
    if (truncated) {
      // O GSC ordena por cliques desc, entao o corte preserva o topo — que e o
      // que um dashboard usa. Mas quem opera precisa saber que a cauda ficou de
      // fora.
      context.logger.warn(
        `${this.id}: teto de ${maxRows} linhas atingido em ${level} — a cauda longa ficou de fora (ajuste GSC_MAX_ROWS ou reduza a janela)`,
      );
    }
    return points;
  }
}
