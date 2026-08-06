import type { AdapterCredentialsService } from './adapter-credentials.service';
import type { AdapterRegistry } from './adapter.registry';
import type { SourceAdapter } from './adapter.interface';
import { EtlHttpClient, EtlHttpError } from './etl-http.client';
import { EtlRunnerService } from './etl-runner.service';
import type { EtlJobsService } from './etl-jobs.service';
import type { MetricsSinkService } from './metrics-sink.service';

const JOB = {
  id: 'job-1',
  tenantId: 'tenant-A',
  source: 'fake',
  accountId: 'acc-1',
  windowStart: new Date('2026-07-01T00:00:00Z'),
  windowEnd: new Date('2026-07-02T00:00:00Z'),
  granularity: 'day' as const,
  attempts: 1,
};

// Cada dependencia e um jest.fn autonomo (padrao do repo — evita unbound-method).
function build(adapter: SourceAdapter | null) {
  const markRunning = jest.fn(() => Promise.resolve({ ...JOB }));
  const markSucceeded = jest.fn(() => Promise.resolve());
  const markFailed = jest.fn(() => Promise.resolve());
  const jobs = {
    markRunning,
    markSucceeded,
    markFailed,
  } as unknown as EtlJobsService;

  const get = jest.fn(() => adapter);
  const registry = { get } as unknown as AdapterRegistry;

  const upsert = jest.fn(() => Promise.resolve(0));
  const sink = { upsert } as unknown as MetricsSinkService;

  // O resolver de credencial e criado POR TENANT pelo runner: o teste captura
  // com qual tenant ele foi amarrado.
  // Devolve um token que CARREGA o tenant/provider pedidos: se a amarracao
  // vazasse, o proprio valor entregaria.
  const accessToken = jest.fn((tenantId: string, provider: string) =>
    Promise.resolve(`token:${tenantId}:${provider}`),
  );
  const forTenant = jest.fn((tenantId: string) => ({
    accessToken: (provider: string) => accessToken(tenantId, provider),
  }));
  const credentials = { forTenant } as unknown as AdapterCredentialsService;

  // Anuncio da rodada (`metrics.ingested`, F3-T5): o teste so precisa capturar
  // que saiu — a entrega e do bus.
  const publish = jest.fn(() => Promise.resolve());

  const service = new EtlRunnerService(
    jobs,
    registry,
    sink,
    {} as unknown as EtlHttpClient,
    credentials,
    { publish },
  );
  return {
    service,
    markRunning,
    markSucceeded,
    markFailed,
    upsert,
    forTenant,
    accessToken,
    publish,
  };
}

function fakeAdapter(points: number): SourceAdapter {
  return {
    id: 'fake',
    displayName: 'fake',
    fetch: () =>
      Promise.resolve(
        Array.from({ length: points }, (_, i) => ({
          metric: 'impressions',
          value: i,
          ts: new Date('2026-07-01T00:00:00Z'),
          dimensions: { campaign_id: `c${i}` },
        })),
      ),
  };
}

describe('EtlRunnerService', () => {
  const savedEnv = { ...process.env };
  afterEach(() => {
    process.env = { ...savedEnv };
  });

  it('sucesso: busca pelo adapter, grava no sink e marca succeeded', async () => {
    const { service, markSucceeded, upsert } = build(fakeAdapter(3));
    upsert.mockResolvedValue(3);

    const outcome = await service.run('tenant-A', 'job-1');

    expect(outcome).toEqual({ status: 'succeeded', pointsIngested: 3 });
    expect(upsert).toHaveBeenCalledWith(
      'tenant-A',
      { source: 'fake', accountId: 'acc-1', granularity: 'day' },
      expect.any(Array),
    );
    expect(markSucceeded).toHaveBeenCalledWith('tenant-A', 'job-1', 3);
  });

  it('o adapter recebe a janela do job (nao inventa a sua)', async () => {
    const fetch = jest.fn(() => Promise.resolve([]));
    const { service } = build({ id: 'fake', displayName: 'fake', fetch });

    await service.run('tenant-A', 'job-1');

    expect(fetch).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 'tenant-A',
        accountId: 'acc-1',
        window: {
          start: JOB.windowStart,
          end: JOB.windowEnd,
          granularity: 'day',
        },
      }),
    );
  });

  // 🔒 F2-T3: o adapter recebe um resolver de credencial JA amarrado ao tenant
  // do job. Nao existe parametro de tenant para ele passar errado — e por isso
  // que este teste checa a AMARRACAO, nao um WHERE.
  it('a credencial entregue ao adapter e escopada ao tenant do job', async () => {
    const seen: string[] = [];
    const fetch = jest.fn(
      (context: { credentials: { accessToken(p: string): Promise<string> } }) =>
        context.credentials.accessToken('meta_ads').then((token) => {
          seen.push(token);
          return [];
        }),
    );
    const { service, forTenant, accessToken } = build({
      id: 'fake',
      displayName: 'fake',
      fetch,
    });

    await service.run('tenant-A', 'job-1');

    expect(forTenant).toHaveBeenCalledWith('tenant-A');
    expect(forTenant).toHaveBeenCalledTimes(1);
    // O provider vem do adapter; o tenant, do runner — nunca do adapter.
    expect(accessToken).toHaveBeenCalledWith('tenant-A', 'meta_ads');
    expect(seen).toEqual(['token:tenant-A:meta_ads']);
  });

  it('sem conexao ativa: motivo NOSSO chega inteiro ao job (nao "falha inesperada")', async () => {
    const missing = new Error('sem conexao ativa de meta_ads para este tenant');
    missing.name = 'MissingCredentialError';
    const fetch = jest.fn(() => Promise.reject(missing));
    const { service, markFailed } = build({
      id: 'meta_ads',
      displayName: 'Meta Ads',
      fetch,
    });

    await expect(service.run('tenant-A', 'job-1')).rejects.toThrow();
    expect(markFailed).toHaveBeenCalledWith(
      'tenant-A',
      'job-1',
      'sem conexao ativa de meta_ads para este tenant',
    );
  });

  it('job removido entre publicar e rodar => gone, sem tocar o adapter', async () => {
    const { service, markRunning, upsert } = build(fakeAdapter(1));
    markRunning.mockResolvedValue(null as never);

    const outcome = await service.run('tenant-A', 'job-1');

    expect(outcome).toEqual({ status: 'gone' });
    expect(upsert).not.toHaveBeenCalled();
  });

  it('falha da fonte: marca failed com motivo SANITIZADO e relanca (redelivery)', async () => {
    const fetch = jest.fn(() =>
      Promise.reject(new EtlHttpError(503, 'a fonte respondeu 503')),
    );
    const { service, markFailed } = build({
      id: 'fake',
      displayName: 'fake',
      fetch,
    });

    await expect(service.run('tenant-A', 'job-1')).rejects.toBeInstanceOf(
      EtlHttpError,
    );
    expect(markFailed).toHaveBeenCalledWith(
      'tenant-A',
      'job-1',
      'a fonte respondeu 503',
    );
  });

  it('erro inesperado nao vaza detalhe para a coluna last_error', async () => {
    const fetch = jest.fn(() =>
      Promise.reject(new Error('conexao com senha=SEGREDO recusada')),
    );
    const { service, markFailed } = build({
      id: 'fake',
      displayName: 'fake',
      fetch,
    });

    await expect(service.run('tenant-A', 'job-1')).rejects.toThrow();
    expect(markFailed).toHaveBeenCalledWith(
      'tenant-A',
      'job-1',
      'falha inesperada na ingestao',
    );
  });

  it('fonte fora do registry => failed, sem relancar erro de tipo estranho', async () => {
    const { service, markFailed } = build(null);

    await expect(service.run('tenant-A', 'job-1')).rejects.toThrow(
      'fonte desconhecida: fake',
    );
    expect(markFailed).toHaveBeenCalledWith(
      'tenant-A',
      'job-1',
      'fonte desconhecida: fake',
    );
  });

  it('POISON MESSAGE: no teto de tentativas desiste e NAO relanca', async () => {
    process.env.ETL_MAX_JOB_ATTEMPTS = '3';
    const { service, markRunning, markFailed, upsert } = build(fakeAdapter(1));
    // 4a tentativa (attempts ja incrementado pelo markRunning).
    markRunning.mockResolvedValue({ ...JOB, attempts: 4 });

    const outcome = await service.run('tenant-A', 'job-1');

    // Sem throw => o consumer da ACK => a mensagem sai da fila de vez.
    expect(outcome).toEqual({
      status: 'failed',
      reason: 'desistindo apos 3 tentativas',
    });
    expect(upsert).not.toHaveBeenCalled();
    expect(markFailed).toHaveBeenCalledWith(
      'tenant-A',
      'job-1',
      'desistindo apos 3 tentativas',
    );
  });
});
