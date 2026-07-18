import { Module, OnModuleDestroy } from '@nestjs/common';
import Redis from 'ioredis';

export const REDIS_CLIENT = 'REDIS_CLIENT';

const redisUrl = process.env.REDIS_URL ?? 'redis://localhost:6379';
const redisClient = new Redis(redisUrl);

@Module({
  providers: [{ provide: REDIS_CLIENT, useValue: redisClient }],
  exports: [REDIS_CLIENT],
})
export class RedisModule implements OnModuleDestroy {
  async onModuleDestroy(): Promise<void> {
    await redisClient.quit();
  }
}
