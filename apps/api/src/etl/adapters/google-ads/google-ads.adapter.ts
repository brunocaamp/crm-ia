import { Injectable } from '@nestjs/common';
import type {
  AdapterContext,
  MetricPointInput,
  SourceAdapter,
} from '../../adapter.interface';
import { OperationBudgetService } from '../../operation-budget.service';
import {
  buildConversionQuery,
  buildMetricsQuery,
  GOOGLE_ADS_LEVELS,
  isGoogleAdsLevel,
  type DateRange,
  type GoogleAdsLevel,
} from './gaql';
import {
  nextPageToken,
  normalizeConversionRow,
  normalizeMetricsRow,
  searchRows,
  type GoogleAdsRow,
  type GoogleAdsSearchResponse,
} from './google-ads.normalizer';

// O id da fonte no ETL e o MESMO string do DataSourceProvider da F2-T1: e a
// conexao daquele provider que fornece o token deste adapter.
export const GOOGLE_ADS_SOURCE_ID = 'google_ads';

// A versao vai na env junto com o host: o Google descontinua versao da API mais
// ou menos uma vez por ano, e subir de versao nao pode exigir deploy de codigo.
const DEFAULT_BASE_URL = 'https://googleads.googleapis.com/v21';
const DEFAULT_PAGE_SIZE = 10000;
const MAX_PAGE_SIZE = 10000;
const DEFAULT_MAX_PAGES = 20;
// Teto do Basic access do developer token. Standard access e praticamente
// ilimitado — la se configura 0 (desliga o contador).
const DEFAULT_DAILY_BUDGET = 15000;

// Erro de uso do adapter (janela/conta/config invalida, orcamento estourado).
// Nome proprio: o runner o classifica como motivo NOSSO e o expoe sanitizado no
// job, em vez de "falha inesperada na ingestao".
export class GoogleAdsAdapterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GoogleAdsAdapterError';
  }
}

function baseUrl(): string {
  return process.env.GOOGLE_ADS_BASE_URL ?? DEFAULT_BASE_URL;
}

function positiveEnv(name: string, fallback: number, max: number): number {
  const value = Number(process.env[name] ?? '');
  if (!Number.isFinite(value) || value <= 0) {
    return fallback;
  }
  return Math.min(Math.floor(value), max);
}

function configuredLevels(): GoogleAdsLevel[] {
  const raw = process.env.GOOGLE_ADS_LEVELS;
  if (!raw) {
    return [...GOOGLE_ADS_LEVELS];
  }
  const levels = raw
    .split(',')
    .map((value) => value.trim())
    .filter(isGoogleAdsLevel);
  return levels.length > 0 ? levels : [...GOOGLE_ADS_LEVELS];
}

// Default LIGADO: sem isto nao ha conversao por tipo, e CPL por tipo e
// exatamente o que um time de trafego olha. Desligar corta pela metade as
// operacoes gastas na cota.
function conversionBreakdownEnabled(): boolean {
  return (process.env.GOOGLE_ADS_CONVERSION_BREAKDOWN ?? 'true') !== 'false';
}

function dailyBudget(): number {
  const raw = process.env.GOOGLE_ADS_DAILY_OPERATIONS_BUDGET;
  if (raw === undefined || raw.trim() === '') {
    return DEFAULT_DAILY_BUDGET;
  }
  const value = Number(raw);
  // Negativo/lixo cai no default; 0 e uma escolha valida (sem teto).
  return Number.isFinite(value) && value >= 0 ? value : DEFAULT_DAILY_BUDGET;
}

// 🔒 Segredo, so de env — nunca no codigo, nunca em log, nunca no corpo/query
// da chamada (vai em header). Falta dele e falha FECHADA: sem developer token o
// Google recusaria tudo, e um erro nosso e mais util que o 403 dele.
function requireDeveloperToken(): string {
  const token = process.env.GOOGLE_ADS_DEVELOPER_TOKEN?.trim();
  if (!token) {
    throw new GoogleAdsAdapterError(
      'GOOGLE_ADS_DEVELOPER_TOKEN nao configurado',
    );
  }
  return token;
}

// 🔒 O `accountId` do job vem de DTO de usuario e entra no CAMINHO da URL. Sem
// validacao estrita, um id forjado sairia chamando outro recurso da API com o
// token do tenant. Aceita a forma que o Google exibe na UI (`123-456-7890`) e a
// que a API exige (so digitos) — canonizar as duas no enfileiramento tambem
// evita que a mesma conta vire duas series.
export function normalizeCustomerId(raw: string): string {
  const digits = raw.trim().replace(/[-\s]/g, '');
  if (!/^\d{10}$/.test(digits)) {
    throw new GoogleAdsAdapterError(
      'customer id do Google Ads invalido (esperado 10 digitos, com ou sem hifens)',
    );
  }
  return digits;
}

// [start, end) da janela -> intervalo do GAQL, que e INCLUSIVO nos dois lados.
export function toDateRange(window: { start: Date; end: Date }): DateRange {
  const lastMs = window.end.getTime() - 1;
  if (lastMs < window.start.getTime()) {
    throw new GoogleAdsAdapterError('janela vazia');
  }
  return {
    since: window.start.toISOString().slice(0, 10),
    until: new Date(lastMs).toISOString().slice(0, 10),
  };
}

// Duration do proto3 JSON: "30s", "1.500s". Tambem aceita numero puro, por via
// das duvidas.
function durationToSeconds(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? raw : null;
  }
  if (typeof raw !== 'string') {
    return null;
  }
  const match = /^(\d+(?:\.\d+)?)s$/.exec(raw.trim());
  if (!match) {
    return null;
  }
  const seconds = Number(match[1]);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
}

// Procura recursivamente o maior `retryDelay` do corpo de erro. Busca por chave
// em vez de caminho fixo de proposito: o Google aninha isso fundo
// (`error.details[].errors[].details.quotaErrorDetails.retryDelay`) e o caminho
// muda com a versao da API — a chave, nao.
//
// 🔒 Devolve so um numero. O corpo cru (que pode carregar id de conta e
// mensagem do provedor) nunca sai daqui — mesma regra do `isMetaRateLimitError`.
export function parseGoogleAdsRetryDelaySeconds(
  payload: unknown,
): number | null {
  if (Array.isArray(payload)) {
    const found = payload
      .map((item) => parseGoogleAdsRetryDelaySeconds(item))
      .filter((value): value is number => value !== null);
    return found.length > 0 ? Math.max(...found) : null;
  }
  if (typeof payload !== 'object' || payload === null) {
    return null;
  }
  const found: number[] = [];
  for (const [key, value] of Object.entries(payload)) {
    if (key === 'retryDelay') {
      const seconds = durationToSeconds(value);
      if (seconds !== null) {
        found.push(seconds);
      }
      continue;
    }
    const nested = parseGoogleAdsRetryDelaySeconds(value);
    if (nested !== null) {
      found.push(nested);
    }
  }
  return found.length > 0 ? Math.max(...found) : null;
}

interface LevelRequest {
  url: string;
  headers: Record<string, string>;
  range: DateRange;
}

// Adapter do Google Ads (F2-T4) — a SEGUNDA fonte real sobre o framework da
// F2-T2, e a prova de que o nucleo nao e "generico o suficiente para o Meta":
// aqui a chamada e POST com linguagem de consulta, o dinheiro vem em micros, o
// rate-limit chega com o tempo de espera no CORPO e a cota nao aparece em
// header nenhum. Nada disso vazou para o nucleo alem de dois ganchos genericos.
//
// O que ele continua NAO fazendo: nao trata 429, nao calcula backoff, nao
// guarda cache, nao decripta token, nao conhece Postgres nem idempotencia.
//
// 100% read-only: nao existe uma unica escrita no Google neste arquivo.
@Injectable()
export class GoogleAdsSourceAdapter implements SourceAdapter {
  readonly id = GOOGLE_ADS_SOURCE_ID;
  readonly displayName = 'Google Ads (trafego pago)';

  // Injetado por CONSTRUTOR, nao pelo AdapterContext: cota global por
  // credencial de aplicacao e coisa desta fonte (e do GSC amanha), nao de toda
  // fonte — diferente da credencial da F2-T1, que foi para o contexto porque
  // todo adapter real precisa dela.
  constructor(private readonly budget: OperationBudgetService) {}

  normalizeAccountId(raw: string): string {
    return normalizeCustomerId(raw);
  }

  async fetch(context: AdapterContext): Promise<MetricPointInput[]> {
    if (context.window.granularity !== 'day') {
      // O relatorio quebra o tempo por `segments.date` — dia da timezone da
      // conta. Nao ha granularidade horaria real a ingerir.
      throw new GoogleAdsAdapterError(
        'Google Ads so ingere granularidade "day" (o relatorio e diario)',
      );
    }

    const customerId = normalizeCustomerId(context.accountId);
    const range = toDateRange(context.window);
    // Config invalida falha ANTES de tocar o cofre: janela/conta/token de
    // desenvolvedor errados nao chegam a decriptar credencial nenhuma.
    const developerToken = requireDeveloperToken();
    const accessToken = await context.credentials.accessToken('google_ads');

    const request: LevelRequest = {
      url: `${baseUrl()}/customers/${customerId}/googleAds:search`,
      headers: this.buildHeaders(accessToken, developerToken),
      range,
    };

    const points: MetricPointInput[] = [];
    for (const level of configuredLevels()) {
      points.push(
        ...(await this.runQuery(
          context,
          request,
          level,
          buildMetricsQuery(level, range),
          normalizeMetricsRow,
        )),
      );
      if (conversionBreakdownEnabled()) {
        points.push(
          ...(await this.runQuery(
            context,
            request,
            level,
            buildConversionQuery(level, range),
            normalizeConversionRow,
          )),
        );
      }
    }

    context.logger.log(
      `${this.id}: ${points.length} pontos de ${customerId} (${range.since}..${range.until})`,
    );
    return points;
  }

  private buildHeaders(
    accessToken: string,
    developerToken: string,
  ): Record<string, string> {
    // 🔒 Ambos os segredos vao em HEADER: fora da URL (que o axios poe em
    // mensagem de erro), fora do corpo e portanto fora da chave de cache —
    // rotacionar token nao invalida cache, e cache nao guarda credencial.
    const headers: Record<string, string> = {
      Authorization: `Bearer ${accessToken}`,
      'developer-token': developerToken,
    };
    const loginCustomerId = process.env.GOOGLE_ADS_LOGIN_CUSTOMER_ID?.trim();
    if (loginCustomerId) {
      try {
        headers['login-customer-id'] = normalizeCustomerId(loginCustomerId);
      } catch {
        throw new GoogleAdsAdapterError(
          'GOOGLE_ADS_LOGIN_CUSTOMER_ID invalido (esperado 10 digitos)',
        );
      }
    }
    return headers;
  }

  private async runQuery(
    context: AdapterContext,
    request: LevelRequest,
    level: GoogleAdsLevel,
    query: string,
    normalize: (row: GoogleAdsRow, level: GoogleAdsLevel) => MetricPointInput[],
  ): Promise<MetricPointInput[]> {
    const pageSize = positiveEnv(
      'GOOGLE_ADS_PAGE_SIZE',
      DEFAULT_PAGE_SIZE,
      MAX_PAGE_SIZE,
    );
    const maxPages = positiveEnv(
      'GOOGLE_ADS_MAX_PAGES',
      DEFAULT_MAX_PAGES,
      200,
    );
    const budget = dailyBudget();

    const points: MetricPointInput[] = [];
    let pageToken: string | undefined;
    let skipped = 0;
    let pages = 0;
    let truncated = false;

    while (pages < maxPages) {
      // Cota de operacoes/dia do developer token. Conta a INTENCAO de chamar,
      // que e a unica coisa visivel daqui — o contador e uma ESTIMATIVA, nao a
      // contabilidade do Google: um cache-hit do EtlHttpClient consome
      // orcamento sem gastar operacao de verdade (conta a mais), e as
      // retentativas internas do cliente nao passam por aqui (conta a menos). O
      // numero autoritativo continua sendo o do console do Google; isto e a
      // trava para nao descobrir o teto pelo erro.
      if (!(await this.budget.consume(this.id, budget))) {
        throw new GoogleAdsAdapterError(
          `orcamento diario de ${budget} operacoes do Google Ads esgotado`,
        );
      }

      const response = await context.http.request<GoogleAdsSearchResponse>({
        source: this.id,
        tenantId: context.tenantId,
        url: request.url,
        method: 'POST',
        data:
          pageToken === undefined
            ? { query, pageSize }
            : { query, pageSize, pageToken },
        headers: request.headers,
        // O Google manda 429 SEM `Retry-After`: o tempo de espera vem dentro do
        // erro de quota. Sem este gancho o backoff chutaria a espera.
        retryDelayFromBody: parseGoogleAdsRetryDelaySeconds,
      });
      pages += 1;

      const rows = searchRows(response);
      for (const row of rows) {
        const rowPoints = normalize(row, level);
        if (rowPoints.length === 0) {
          skipped += 1;
          continue;
        }
        points.push(...rowPoints);
      }

      const next = nextPageToken(response);
      if (rows.length === 0 || next === undefined) {
        break;
      }
      if (pages >= maxPages) {
        // Ainda havia pagina, mas o teto chegou: a janela sai INCOMPLETA e o
        // log precisa dizer isso (reprocessar e barato, mas so se alguem sabe).
        truncated = true;
        break;
      }
      pageToken = next;
    }

    if (skipped > 0) {
      // Nao e catch silencioso: a linha caiu, e o log diz quantas e por quê.
      context.logger.warn(
        `${this.id}: ${skipped} linha(s) de ${level} ignorada(s) (sem segments.date, sem id do nivel ou sem valor)`,
      );
    }
    if (truncated) {
      context.logger.warn(
        `${this.id}: teto de ${maxPages} paginas atingido em ${level} — janela INCOMPLETA (aumente GOOGLE_ADS_MAX_PAGES ou reduza a janela)`,
      );
    }
    return points;
  }
}
