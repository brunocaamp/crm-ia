import type { EventEnvelope } from '@crm-ia/shared';
import type { EventPublisher } from '../bus/event-bus.interface';
import type { DataSourceConnectionsService } from './data-source-connections.service';
import {
  CONNECTION_BROKEN_TOPIC,
  DataSourceRefreshService,
} from './data-source-refresh.service';
import {
  DataSourceProviderError,
  type ProviderOAuthClient,
} from './provider-oauth.client';

// Cada dependencia e um jest.fn autonomo (padrao do repo) — os asserts usam a
// referencia direta, sem tocar o metodo via objeto (evita unbound-method).
function build() {
  const loadForRefresh = jest.fn();
  const applyRefreshResult = jest.fn();
  const markBroken = jest.fn();
  const connections = {
    loadForRefresh,
    applyRefreshResult,
    markBroken,
  } as unknown as DataSourceConnectionsService;

  const refreshTokens = jest.fn();
  const providerClient = {
    refreshTokens,
  } as unknown as ProviderOAuthClient;

  const published: Array<{ topic: string; envelope: EventEnvelope<unknown> }> =
    [];
  const publish = jest.fn((topic: string, envelope: EventEnvelope<unknown>) => {
    published.push({ topic, envelope });
    return Promise.resolve();
  });
  const eventBus: EventPublisher = { publish };

  const service = new DataSourceRefreshService(
    connections,
    providerClient,
    eventBus,
  );
  return {
    service,
    loadForRefresh,
    applyRefreshResult,
    markBroken,
    refreshTokens,
    published,
  };
}

describe('DataSourceRefreshService', () => {
  it('renova com sucesso: persiste novo token + janela, sem alerta', async () => {
    const {
      service,
      loadForRefresh,
      applyRefreshResult,
      refreshTokens,
      published,
    } = build();
    loadForRefresh.mockResolvedValue({
      connection: { id: 'c1', provider: 'gsc' },
      accessToken: 'AT',
      refreshToken: 'RT',
    });
    refreshTokens.mockResolvedValue({
      accessToken: 'AT2',
      refreshToken: 'RT',
      expiresAt: new Date(Date.now() + 3600_000),
      scope: null,
    });

    const outcome = await service.refreshConnection('tenant-A', 'c1');

    expect(outcome.status).toBe('refreshed');
    if (outcome.status === 'refreshed') {
      expect(outcome.refreshAt).toBeInstanceOf(Date);
    }
    expect(applyRefreshResult).toHaveBeenCalledWith(
      'tenant-A',
      'c1',
      { accessToken: 'AT2', refreshToken: 'RT' },
      expect.anything(),
    );
    expect(published).toHaveLength(0);
  });

  it('falha do provedor: marca error + publica alerta datasource.connection.broken', async () => {
    const { service, loadForRefresh, markBroken, refreshTokens, published } =
      build();
    loadForRefresh.mockResolvedValue({
      connection: { id: 'c1', provider: 'gsc' },
      accessToken: 'AT',
      refreshToken: 'RT',
    });
    refreshTokens.mockRejectedValue(new DataSourceProviderError('status 400'));

    const outcome = await service.refreshConnection('tenant-A', 'c1');

    expect(outcome).toEqual({ status: 'broken', reason: 'status 400' });
    expect(markBroken).toHaveBeenCalledWith('tenant-A', 'c1', 'status 400');
    expect(published).toHaveLength(1);
    expect(published[0].topic).toBe(CONNECTION_BROKEN_TOPIC);
    expect(published[0].envelope.tenantId).toBe('tenant-A');
    expect(published[0].envelope.payload).toEqual({
      connectionId: 'c1',
      provider: 'gsc',
      reason: 'status 400',
    });
  });

  it('conexao removida entre agendar e rodar: outcome gone, sem chamar provedor', async () => {
    const { service, loadForRefresh, markBroken, refreshTokens, published } =
      build();
    loadForRefresh.mockResolvedValue(null);

    const outcome = await service.refreshConnection('tenant-A', 'c1');

    expect(outcome).toEqual({ status: 'gone' });
    expect(refreshTokens).not.toHaveBeenCalled();
    expect(markBroken).not.toHaveBeenCalled();
    expect(published).toHaveLength(0);
  });
});
