import { Inject, Injectable, Logger } from '@nestjs/common';
import type Redis from 'ioredis';
import { REDIS_CLIENT } from '../redis/redis.module';

// A chave e datada (UTC), entao 48h cobre o dia inteiro com folga e ainda
// deixa o dia anterior legivel para diagnostico.
const KEY_TTL_SECONDS = 48 * 3600;

// Orcamento de OPERACOES POR DIA de uma fonte (F2-T4).
//
// Por que existe: a guarda de rate-limit (F2-T2/T3) e reativa+proativa a partir
// dos headers de USO que o provedor devolve. O Google Ads nao devolve nenhum —
// a cota "operacoes/dia" do developer token (15k no Basic access, praticamente
// ilimitada no Standard) so aparece no console deles. Sem contar do nosso lado,
// o unico aviso de que a cota acabou seria o erro que ja perdeu o dia.
//
// 🔒 A chave e GLOBAL, nao por tenant — de proposito, e este e o unico contador
// do ETL que nao e escopado por tenant. A cota pertence ao DEVELOPER TOKEN, que
// e um so para toda a instalacao: fatiar por tenant contaria uma coisa que nao
// existe. Consequencia honesta: um tenant pode consumir o orcamento do dia dos
// outros (fatiar por tenant = follow-up). Nada de dado cruza a fronteira — o
// valor guardado e um inteiro.
@Injectable()
export class OperationBudgetService {
  private readonly logger = new Logger(OperationBudgetService.name);

  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

  private key(source: string, now: Date): string {
    return `etl:ops:${source}:${now.toISOString().slice(0, 10)}`;
  }

  // Consome `count` operacoes do orcamento do dia. `false` = estourou (o
  // chamador decide o que fazer; aqui nao ha excecao para nao amarrar o erro de
  // uma fonte ao nucleo).
  //
  // `budget <= 0` significa SEM TETO (Standard access): o contador nem roda.
  async consume(
    source: string,
    budget: number,
    count = 1,
    now: Date = new Date(),
  ): Promise<boolean> {
    if (!Number.isFinite(budget) || budget <= 0) {
      return true;
    }
    const key = this.key(source, now);
    // INCR primeiro e conferir depois: ler-entao-escrever deixaria duas
    // replicas passarem juntas pelo teto. Uma operacao recusada tambem conta —
    // e um erro para menos no orcamento, nunca para mais.
    const used = await this.redis.incrby(key, count);
    // TTL renovado a cada volta (em vez de so na primeira): se o processo
    // morresse entre o INCR e o EXPIRE, a chave ficaria eterna.
    await this.redis.expire(key, KEY_TTL_SECONDS);

    if (used > budget) {
      this.logger.warn(
        `${source}: orcamento diario de ${budget} operacoes esgotado (${used} consumidas hoje)`,
      );
      return false;
    }
    return true;
  }

  // Quanto ja foi consumido hoje (logs e testes).
  async used(source: string, now: Date = new Date()): Promise<number> {
    const raw = await this.redis.get(this.key(source, now));
    const value = Number(raw ?? 0);
    return Number.isFinite(value) ? value : 0;
  }
}
