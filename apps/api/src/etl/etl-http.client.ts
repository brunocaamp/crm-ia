import { HttpService } from '@nestjs/axios';
import { Injectable, Logger, Optional } from '@nestjs/common';
import type { AxiosRequestConfig } from 'axios';
import {
  computeBackoffDelay,
  maxRetries,
  parseRetryAfterSeconds,
} from './backoff';
import { EtlCacheService } from './etl-cache.service';
import { RateLimitGuard } from './rate-limit.guard';

const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504]);

// 🔒 Erro de fonte externa NUNCA carrega o corpo cru da resposta: pode conter
// token, PII da conta ou instrucao injetada. So status + mensagem curta —
// mesma regra do ProviderError (F1-T1) e do DataSourceProviderError (F2-T1).
export class EtlHttpError extends Error {
  constructor(
    readonly status: number | null,
    message: string,
  ) {
    super(message);
    this.name = 'EtlHttpError';
  }
}

export interface EtlRequestOptions {
  // Fonte (id do adapter) e tenant: escopam cache E pausa de rate-limit.
  source: string;
  tenantId: string;
  url: string;
  method?: 'GET' | 'POST';
  params?: Record<string, string | number | boolean | undefined>;
  headers?: Record<string, string>;
  data?: unknown;
  // 0 desliga o cache para esta chamada (default: ETL_CACHE_TTL_SECONDS).
  cacheTtlSeconds?: number;
  // Alguns provedores mandam rate-limit com status de erro comum: o Meta
  // responde 400/403 com `error.code` 4/17/32/613/80000+ para "voce estourou a
  // cota", que e espera, nao falha. Sem este gancho o job morreria num erro que
  // so pedia paciencia.
  //
  // 🔒 Quem inspeciona o corpo e a FONTE (que conhece o contrato dela); o
  // nucleo so recebe um boolean. O corpo cru nunca entra em erro nem em log —
  // mesma regra do EtlHttpError.
  retryableBody?: (payload: unknown) => boolean;
  // Irmao do anterior, para quem manda o TEMPO de espera no corpo em vez do
  // header `Retry-After`: o Google Ads devolve 429 com `retryDelay: "30s"`
  // dentro do erro de quota, e sem ler isso o backoff exponencial chutaria uma
  // espera qualquer. Segundos, ou null quando nao ha nada declarado.
  //
  // 🔒 Mesma regra: quem le o corpo e a fonte; o nucleo so recebe um numero.
  retryDelayFromBody?: (payload: unknown) => number | null;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

// O cliente HTTP que os adapters recebem pronto (F2-T2). Este e o ponto do
// card: nenhum adapter reimplementa rate-limit, backoff, jitter ou cache — ele
// so descreve QUAL chamada quer fazer.
//
// Ordem de cada chamada:
//   cache-hit? -> devolve
//   guarda proativa (espera se a fonte esta pausada para este tenant)
//   request
//   le headers de uso -> pode pausar a fonte para as proximas chamadas
//   429/5xx -> espera (Retry-After ou exponencial+jitter) e RETOMA
//   sucesso -> grava no cache
@Injectable()
export class EtlHttpClient {
  private readonly logger = new Logger(EtlHttpClient.name);

  constructor(
    private readonly http: HttpService,
    private readonly guard: RateLimitGuard,
    private readonly cache: EtlCacheService,
    // @Optional: o Nest injeta undefined (nao ha provider para funcao) e o
    // default assume. Os testes passam um sleep falso — a espera do 429 e
    // verificada sem timer real.
    @Optional()
    private readonly sleep: (ms: number) => Promise<void> = defaultSleep,
  ) {}

  async request<T>(options: EtlRequestOptions): Promise<T> {
    const { source, tenantId, url, method = 'GET' } = options;
    const useCache = options.cacheTtlSeconds !== 0;
    const cacheKey = this.cache.key(source, tenantId, {
      method,
      url,
      params: options.params ?? null,
      data: options.data ?? null,
    });

    if (useCache) {
      const cached = await this.cache.get<T>(cacheKey);
      if (cached !== null) {
        return cached;
      }
    }

    const config: AxiosRequestConfig = {
      url,
      method,
      params: options.params,
      headers: options.headers,
      data: options.data,
      // Nunca lanca por status: o tratamento de 429/5xx e nosso.
      validateStatus: () => true,
    };

    const retries = maxRetries();
    let lastStatus: number | null = null;

    for (let attempt = 0; attempt <= retries; attempt += 1) {
      await this.guard.beforeRequest(source, tenantId);

      let status: number | null = null;
      let headers: Record<string, string | string[] | undefined> = {};
      let payload: unknown;

      try {
        const response = await this.http.axiosRef.request<T>(config);
        status = response.status;
        headers = response.headers as Record<
          string,
          string | string[] | undefined
        >;
        payload = response.data;
      } catch {
        // Falha de transporte (DNS, timeout, socket): tratada como retryable.
        // O erro do axios e descartado DE PROPOSITO — a mensagem dele carrega a
        // URL completa, que pode trazer segredo em query string.
        this.logger.warn(
          `${source}: falha de transporte na tentativa ${attempt + 1}`,
        );
        if (attempt < retries) {
          await this.sleep(computeBackoffDelay(attempt));
          continue;
        }
        throw new EtlHttpError(null, 'falha de transporte ao chamar a fonte');
      }

      await this.guard.afterResponse(source, tenantId, headers);
      lastStatus = status;

      // Rate-limit disfarcado de erro comum conta como retryable (e como pausa
      // da fonte: o teto e por credencial, entao insistir so piora).
      const throttledBody =
        status >= 400 && (options.retryableBody?.(payload) ?? false);

      if (
        (RETRYABLE_STATUS.has(status) || throttledBody) &&
        attempt < retries
      ) {
        // Tempo DECLARADO pelo provedor: header `Retry-After` ou, para quem
        // manda no corpo, o gancho da fonte (F2-T4).
        const declaredSeconds =
          parseRetryAfterSeconds(headers['retry-after']) ??
          options.retryDelayFromBody?.(payload) ??
          null;
        const delay = computeBackoffDelay(attempt, {
          retryAfterSeconds: declaredSeconds,
        });
        if (status === 429 || throttledBody) {
          // A janela do 429 vale para as PROXIMAS chamadas desta fonte/tenant,
          // nao so para esta tentativa — senao um job paralelo bate de novo.
          //
          // A pausa segue o tempo DECLARADO, nao o teto do backoff: sao coisas
          // diferentes. O backoff limita quanto o WORKER dorme numa tentativa
          // (8s por default — ele nao pode travar); a janela do provedor pode
          // ser bem maior. Pausar so 8s quando o provedor disse 30 garantiria
          // bater na porta fechada de novo. O `beforeRequest` absorve o resto em
          // fatias, e o `guard.pause` ainda aplica o teto absoluto
          // (ETL_RATE_LIMIT_MAX_PAUSE_SECONDS) — valor de terceiro nao manda
          // sozinho.
          const pauseMs =
            declaredSeconds !== null
              ? Math.max(delay, declaredSeconds * 1000)
              : delay;
          await this.guard.pause(source, tenantId, pauseMs);
        }
        this.logger.warn(
          `${source}: resposta ${status} — nova tentativa (${attempt + 1}/${retries}) em ${Math.round(delay)}ms`,
        );
        await this.sleep(delay);
        continue;
      }

      if (status >= 400) {
        throw new EtlHttpError(status, `a fonte respondeu ${status}`);
      }

      if (useCache) {
        await this.cache.set(cacheKey, payload, options.cacheTtlSeconds);
      }
      // O cast confia na forma do JSON externo. Validar o SHAPE e
      // responsabilidade do adapter (ele conhece o contrato da fonte); o nucleo
      // so garante transporte, retry e cache. Conteudo continua sendo dado
      // nao-confiavel — nunca instrucao.
      return payload as T;
    }

    throw new EtlHttpError(
      lastStatus,
      `a fonte respondeu ${lastStatus ?? 'erro'} apos ${retries + 1} tentativas`,
    );
  }
}
