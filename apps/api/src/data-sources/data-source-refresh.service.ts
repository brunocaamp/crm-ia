import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { EventEnvelope } from '@crm-ia/shared';
import { EVENT_BUS, type EventPublisher } from '../bus/event-bus.interface';
import { DataSourceConnectionsService } from './data-source-connections.service';
import {
  DataSourceProviderError,
  ProviderOAuthClient,
} from './provider-oauth.client';
import { computeRefreshAt } from './refresh-window';
import { providerConfig } from './providers';

export const CONNECTION_BROKEN_TOPIC = 'datasource.connection.broken';

// Resultado de uma tentativa de refresh. O scheduler usa isto para atualizar o
// ZSET: `refreshed` reagenda; `gone`/`broken` desagenda.
export type RefreshOutcome =
  | { status: 'refreshed'; refreshAt: Date }
  | { status: 'gone' }
  | { status: 'broken'; reason: string };

// Renovacao de token de uma conexao (F2-T1). Roda no worker (fora do request).
// Sempre escopado ao tenant recebido: withTenant no acesso a dados, e o alerta
// carimba o mesmo tenant no envelope.
@Injectable()
export class DataSourceRefreshService {
  private readonly logger = new Logger(DataSourceRefreshService.name);

  constructor(
    private readonly connections: DataSourceConnectionsService,
    private readonly providerClient: ProviderOAuthClient,
    @Inject(EVENT_BUS) private readonly eventBus: EventPublisher,
  ) {}

  async refreshConnection(
    tenantId: string,
    connectionId: string,
  ): Promise<RefreshOutcome> {
    const loaded = await this.connections.loadForRefresh(
      tenantId,
      connectionId,
    );
    if (!loaded) {
      // Removida entre agendar e rodar — nada a fazer, so desagendar.
      return { status: 'gone' };
    }
    const config = providerConfig(loaded.connection.provider);

    try {
      const tokens = await this.providerClient.refreshTokens(config, {
        accessToken: loaded.accessToken,
        refreshToken: loaded.refreshToken,
      });
      const refreshAt = computeRefreshAt(config, tokens);
      await this.connections.applyRefreshResult(
        tenantId,
        connectionId,
        { accessToken: tokens.accessToken, refreshToken: tokens.refreshToken },
        { tokenExpiresAt: tokens.expiresAt, refreshAt },
      );
      return { status: 'refreshed', refreshAt };
    } catch (error) {
      const reason =
        error instanceof DataSourceProviderError
          ? error.message
          : 'falha inesperada ao renovar';
      await this.connections.markBroken(tenantId, connectionId, reason);
      await this.publishBrokenAlert(
        tenantId,
        connectionId,
        loaded.connection.provider,
        reason,
      );
      this.logger.warn(
        `conexao ${connectionId} (tenant ${tenantId}) quebrada: ${reason}`,
      );
      return { status: 'broken', reason };
    }
  }

  // Alerta o tenant de uma conexao quebrada. Sink = evento no bus (um notifier
  // consome depois); a entrega real (e-mail/in-app) fica para follow-up. O
  // status/last_error na tabela e o outro canal (visivel no GET /connections).
  private async publishBrokenAlert(
    tenantId: string,
    connectionId: string,
    provider: string,
    reason: string,
  ): Promise<void> {
    const envelope: EventEnvelope<{
      connectionId: string;
      provider: string;
      reason: string;
    }> = {
      eventId: randomUUID(),
      type: CONNECTION_BROKEN_TOPIC,
      tenantId,
      occurredAt: new Date().toISOString(),
      payload: { connectionId, provider, reason },
    };
    await this.eventBus.publish(CONNECTION_BROKEN_TOPIC, envelope);
  }
}
