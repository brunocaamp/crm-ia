import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type Redis from 'ioredis';
import { REDIS_CLIENT } from '../redis/redis.module';
import {
  parseRegainAccessSeconds,
  parseUsageRatio,
  type HeaderBag,
} from './usage-headers';

const DEFAULT_THRESHOLD = 0.9;
const DEFAULT_COOLDOWN_SECONDS = 60;
const DEFAULT_MAX_PAUSE_SECONDS = 3600;
// Fatia de espera (o guard re-checa o TTL a cada fatia) e teto TOTAL por
// chamada: o worker nao pode ficar preso por horas se um cooldown absurdo for
// gravado. Estourado o teto, a request segue e o backoff reativo assume.
const MAX_WAIT_MS = 30_000;
const MAX_TOTAL_WAIT_MS = 5 * 60_000;

function threshold(): number {
  const value = Number(process.env.ETL_RATE_LIMIT_THRESHOLD ?? '');
  return Number.isFinite(value) && value > 0 && value <= 1
    ? value
    : DEFAULT_THRESHOLD;
}

function cooldownMs(): number {
  const value = Number(process.env.ETL_RATE_LIMIT_COOLDOWN_SECONDS ?? '');
  const seconds =
    Number.isFinite(value) && value > 0 ? value : DEFAULT_COOLDOWN_SECONDS;
  return seconds * 1000;
}

// Teto de QUALQUER pausa gravada: o provedor manda o tempo de bloqueio, e um
// valor absurdo (bug do provedor, header adulterado) nao pode congelar a fonte
// para o tenant por um dia. Conteudo de API externa e dado nao-confiavel.
function maxPauseMs(): number {
  const value = Number(process.env.ETL_RATE_LIMIT_MAX_PAUSE_SECONDS ?? '');
  const seconds =
    Number.isFinite(value) && value > 0 ? value : DEFAULT_MAX_PAUSE_SECONDS;
  return seconds * 1000;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

// Guarda de rate-limit PROATIVA (F2-T2). A diferenca para o backoff: o backoff
// reage ao 429 que ja tomamos; a guarda le os headers de uso do provedor e
// PAUSA ANTES de estourar — o que evita o bloqueio em vez de sobreviver a ele.
//
// A pausa mora no Redis com a chave escopada por (fonte, tenant): a conta de
// uso e por credencial do tenant, entao pausar o tenant A jamais pode punir o
// tenant B. Sendo Redis, a pausa tambem vale entre replicas do worker.
@Injectable()
export class RateLimitGuard {
  private readonly logger = new Logger(RateLimitGuard.name);

  constructor(
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    // @Optional: o Nest nao tem provider para uma funcao — injeta undefined e
    // o default assume. Existe para os testes passarem um sleep falso
    // (deterministico, sem timer real).
    @Optional()
    private readonly sleep: (ms: number) => Promise<void> = defaultSleep,
  ) {}

  private pauseKey(source: string, tenantId: string): string {
    return `etl:rl:${source}:${tenantId}`;
  }

  // Chamado ANTES de cada request: se a fonte esta em pausa para este tenant,
  // dorme ate a janela acabar. Devolve o total esperado (util nos testes/logs).
  //
  // Espera em fatias de MAX_WAIT_MS e RE-CHECA o TTL a cada volta: dormir uma
  // fatia so e voltar a chamar o provedor deixaria a pausa passar sempre que o
  // cooldown fosse maior que a fatia (o default de 60s ja e). O teto total
  // evita prender o worker para sempre se um cooldown absurdo for gravado.
  async beforeRequest(source: string, tenantId: string): Promise<number> {
    const key = this.pauseKey(source, tenantId);
    let waited = 0;

    while (waited < MAX_TOTAL_WAIT_MS) {
      const ttlMs = await this.redis.pttl(key);
      if (ttlMs <= 0) {
        break;
      }
      const slice = Math.min(ttlMs, MAX_WAIT_MS, MAX_TOTAL_WAIT_MS - waited);
      if (slice <= 0) {
        break;
      }
      this.logger.warn(
        `${source}/${tenantId} em pausa proativa de rate-limit — aguardando ${slice}ms`,
      );
      await this.sleep(slice);
      waited += slice;
    }
    return waited;
  }

  // Chamado DEPOIS de cada resposta: converte os headers de uso em pausa.
  // Sem header utilizavel (null) nao faz nada — telemetria ausente nunca
  // bloqueia a ingestao.
  //
  // Duas leituras, nesta ordem (F2-T3):
  //  1. BLOQUEIO DECLARADO (`estimated_time_to_regain_access` do Business Use
  //     Case): o provedor disse por quanto tempo estamos fora. Pausa exatamente
  //     isso — usar o cooldown fixo de 60s aqui so garantiria bater na porta
  //     fechada de novo, queimando mais quota de BUC.
  //  2. PERCENTUAL consumido: ainda da para chamar, mas esta perto do teto.
  async afterResponse(
    source: string,
    tenantId: string,
    headers: HeaderBag,
  ): Promise<number | null> {
    const regainSeconds = parseRegainAccessSeconds(headers);
    if (regainSeconds !== null) {
      const durationMs = Math.min(regainSeconds * 1000, maxPauseMs());
      await this.pause(source, tenantId, durationMs);
      this.logger.warn(
        `${source}/${tenantId} BLOQUEADO pelo provedor — pausando ${Math.round(durationMs / 1000)}s (BUC informou ${regainSeconds}s)`,
      );
      return 1;
    }

    const ratio = parseUsageRatio(headers, (header) =>
      this.logger.debug(
        `${source}: header de uso ${header} malformado — guarda proativa sem sinal desta familia`,
      ),
    );
    if (ratio === null || ratio < threshold()) {
      return ratio;
    }
    await this.redis.set(
      this.pauseKey(source, tenantId),
      String(ratio),
      'PX',
      cooldownMs(),
    );
    this.logger.warn(
      `${source}/${tenantId} com ${Math.round(ratio * 100)}% do rate-limit consumido — pausando proativamente`,
    );
    return ratio;
  }

  // Pausa explicita (usada quando o provedor manda 429 com Retry-After: a
  // janela vale para as proximas chamadas da mesma fonte/tenant, nao so para a
  // tentativa atual).
  //
  // A pausa e MONOTONICA: nunca encurta uma que ja esta valendo. Sem isso, a
  // ordem das chamadas do EtlHttpClient trabalharia contra nos — o provedor
  // declara um bloqueio longo no header (`afterResponse` grava, digamos, 60s) e
  // logo em seguida o backoff da tentativa grava os seus ~500ms por cima,
  // apagando o que o provedor mandou e liberando a proxima chamada para bater na
  // porta fechada. Prolongar sempre pode; encurtar, nunca.
  async pause(
    source: string,
    tenantId: string,
    durationMs: number,
  ): Promise<void> {
    if (durationMs <= 0) {
      return;
    }
    const capped = Math.ceil(Math.min(durationMs, maxPauseMs()));
    const key = this.pauseKey(source, tenantId);
    const remaining = await this.redis.pttl(key);
    if (remaining >= capped) {
      return;
    }
    await this.redis.set(key, 'throttled', 'PX', capped);
  }
}
