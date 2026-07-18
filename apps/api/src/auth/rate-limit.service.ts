import { HttpException, HttpStatus, Inject, Injectable } from '@nestjs/common';
import type Redis from 'ioredis';
import { REDIS_CLIENT } from '../redis/redis.module';

function maxAttempts(): number {
  return Number(process.env.LOGIN_RATE_LIMIT_MAX ?? 5);
}

function windowSeconds(): number {
  return Number(process.env.LOGIN_RATE_LIMIT_WINDOW_SECONDS ?? 900);
}

@Injectable()
export class RateLimitService {
  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

  // Janela fixa via INCR+EXPIRE. Chamado ANTES de tocar Postgres/hash —
  // barato, corta forca bruta cedo. Lanca 429 quando excede o limite.
  async checkAndConsume(key: string): Promise<void> {
    const count = await this.redis.incr(key);
    if (count === 1) {
      await this.redis.expire(key, windowSeconds());
    }
    if (count > maxAttempts()) {
      throw new HttpException(
        'Muitas tentativas. Tente novamente mais tarde.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  // Reseta no login bem-sucedido — nao penaliza o proximo login legitimo.
  async reset(key: string): Promise<void> {
    await this.redis.del(key);
  }
}
