import { Module } from '@nestjs/common';
import { RedisModule } from '../redis/redis.module';
import { EVENT_BUS } from './event-bus.interface';
import { RedisStreamsEventBus } from './redis-streams.bus';

// Nao-global de proposito: so quem precisa publicar/consumir importa. Trocar
// de transporte = trocar o useClass aqui; nenhum outro modulo muda.
@Module({
  imports: [RedisModule],
  providers: [{ provide: EVENT_BUS, useClass: RedisStreamsEventBus }],
  exports: [EVENT_BUS],
})
export class BusModule {}
