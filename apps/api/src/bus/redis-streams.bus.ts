import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { EventEnvelope } from '@crm-ia/shared';
import type Redis from 'ioredis';
import { REDIS_CLIENT } from '../redis/redis.module';
import type {
  ConsumerHandle,
  EventBus,
  EventHandler,
} from './event-bus.interface';

// Config via env (mesmo padrao de auth/token.service.ts): lida a cada
// subscribe/uso, nao cacheada — testes de integracao sobrescrevem para
// valores pequenos (ex.: claim idle curto) sem precisar de instancia custom.
function dedupTtlSeconds(): number {
  return Number(process.env.EVENT_BUS_DEDUP_TTL_SECONDS ?? 60 * 60 * 24);
}

function claimIdleMs(): number {
  return Number(process.env.EVENT_BUS_CLAIM_IDLE_MS ?? 30_000);
}

function blockMs(): number {
  return Number(process.env.EVENT_BUS_BLOCK_MS ?? 2_000);
}

const BATCH_SIZE = 10;

function streamKey(topic: string): string {
  return `events:${topic}`;
}

function dedupKey(topic: string, eventId: string): string {
  return `events:dedup:${topic}:${eventId}`;
}

function fieldsToEnvelope<T>(fields: string[]): EventEnvelope<T> {
  // Uma unica entrada de stream carrega um campo 'envelope' com o JSON
  // inteiro — mais simples e sem perda de tipo do que espalhar por campos.
  const idx = fields.indexOf('envelope');
  return JSON.parse(fields[idx + 1]) as EventEnvelope<T>;
}

function isBusyGroupError(error: unknown): boolean {
  return error instanceof Error && error.message.includes('BUSYGROUP');
}

// Publisher/consumer sobre Redis Streams. publish() usa a conexao
// compartilhada (REDIS_CLIENT — XADD nao bloqueia). subscribe() abre uma
// conexao PROPRIA via duplicate(): XREADGROUP...BLOCK prende a conexao ate
// chegar mensagem, e usar a compartilhada travaria rate-limit/refresh token.
@Injectable()
export class RedisStreamsEventBus implements EventBus {
  private readonly logger = new Logger(RedisStreamsEventBus.name);

  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

  async publish<T>(topic: string, envelope: EventEnvelope<T>): Promise<void> {
    await this.redis.xadd(
      streamKey(topic),
      '*',
      'envelope',
      JSON.stringify(envelope),
    );
  }

  async subscribe<T>(
    topic: string,
    groupName: string,
    handler: EventHandler<T>,
  ): Promise<ConsumerHandle> {
    const stream = streamKey(topic);
    const connection = this.redis.duplicate();
    await this.ensureGroup(connection, stream, groupName);

    const consumerName = `${groupName}-${randomUUID()}`;
    let stopped = false;

    // Idempotencia + redelivery em um unico caminho: confere dedup ANTES do
    // handler, so grava a marca de dedup DEPOIS do handler ter sucesso, e so
    // da XACK quando o efeito de negocio de fato aconteceu (ou ja tinha
    // acontecido antes). Se o handler falha, nem ACK nem dedup sao gravados
    // — a entrada fica pendente, elegivel para XAUTOCLAIM.
    const processEntry = async (
      id: string,
      fields: string[],
    ): Promise<void> => {
      const envelope = fieldsToEnvelope<T>(fields);
      const key = dedupKey(topic, envelope.eventId);
      const alreadyProcessed = await connection.get(key);
      if (alreadyProcessed) {
        await connection.xack(stream, groupName, id);
        return;
      }
      try {
        await handler(envelope);
        await connection.set(key, '1', 'EX', dedupTtlSeconds());
        await connection.xack(stream, groupName, id);
      } catch (error) {
        this.logger.warn(
          `Handler falhou para ${stream}/${groupName} id=${id} — mensagem permanece ` +
            `pendente para redelivery via XAUTOCLAIM: ${String(error)}`,
        );
      }
    };

    const reclaimStale = async (): Promise<void> => {
      const [, claimed] = await connection.xautoclaim(
        stream,
        groupName,
        consumerName,
        claimIdleMs(),
        '0',
        'COUNT',
        BATCH_SIZE,
      );
      for (const [id, fields] of claimed as Array<[string, string[]]>) {
        if (stopped) return;
        await processEntry(id, fields);
      }
    };

    const loop = (async (): Promise<void> => {
      while (!stopped) {
        await reclaimStale();
        if (stopped) break;

        const result = await connection.xreadgroup(
          'GROUP',
          groupName,
          consumerName,
          'COUNT',
          BATCH_SIZE,
          'BLOCK',
          blockMs(),
          'STREAMS',
          stream,
          '>',
        );
        if (!result) continue;

        for (const [, entries] of result as Array<
          [string, Array<[string, string[]]>]
        >) {
          for (const [id, fields] of entries) {
            if (stopped) return;
            await processEntry(id, fields);
          }
        }
      }
    })().catch((error: unknown) => {
      if (!stopped) {
        this.logger.error(
          `Loop do consumer ${stream}/${groupName} encerrou com erro: ${String(error)}`,
        );
      }
    });

    return {
      stop: async () => {
        stopped = true;
        await loop;
        connection.disconnect();
      },
    };
  }

  private async ensureGroup(
    connection: Redis,
    stream: string,
    group: string,
  ): Promise<void> {
    try {
      await connection.xgroup('CREATE', stream, group, '0', 'MKSTREAM');
    } catch (error) {
      if (!isBusyGroupError(error)) {
        throw error;
      }
    }
  }
}
