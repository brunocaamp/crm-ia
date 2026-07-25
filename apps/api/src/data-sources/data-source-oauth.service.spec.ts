import { BadRequestException } from '@nestjs/common';
import type Redis from 'ioredis';
import { Role } from '../authz/role';
import { TenantContextService } from '../context/tenant-context.service';
import type { DataSourceConnectionsService } from './data-source-connections.service';
import { DataSourceOAuthService } from './data-source-oauth.service';
import type { ProviderOAuthClient } from './provider-oauth.client';
import type { RefreshSchedulerService } from './refresh-scheduler.service';

const PRINCIPAL = {
  userId: 'user-1',
  tenantId: 'tenant-A',
  role: Role.MANAGER,
};

interface StoredFlow {
  tenantId: string;
  provider: string;
  codeVerifier?: string;
}

function fakeRedis(): { redis: Redis; store: Map<string, string> } {
  const store = new Map<string, string>();
  const redis = {
    set: jest.fn((k: string, v: string) => {
      store.set(k, v);
      return 'OK';
    }),
    get: jest.fn((k: string) => store.get(k) ?? null),
    del: jest.fn((k: string) => (store.delete(k) ? 1 : 0)),
  } as unknown as Redis;
  return { redis, store };
}

function flowState(store: Map<string, string>): string {
  const key = [...store.keys()].find((k) => k.startsWith('ds:oauth:flow:'));
  return key!.replace('ds:oauth:flow:', '');
}

function parseFlow(store: Map<string, string>, state: string): StoredFlow {
  return JSON.parse(store.get(`ds:oauth:flow:${state}`)!) as StoredFlow;
}

// jest.fn autonomos (padrao do repo) para os asserts sem unbound-method.
function build() {
  const { redis, store } = fakeRedis();
  const tenantContext = new TenantContextService();
  const buildAuthorizeUrl = jest.fn(
    (_config: unknown, params: { state: string; codeChallenge?: string }) =>
      `https://authorize.example/?state=${params.state}&challenge=${params.codeChallenge ?? ''}`,
  );
  const exchangeCode = jest.fn();
  const resolveIdentity = jest.fn();
  const providerClient = {
    buildAuthorizeUrl,
    exchangeCode,
    resolveIdentity,
  } as unknown as ProviderOAuthClient;
  const upsertConnection = jest.fn();
  const connections = {
    upsertConnection,
  } as unknown as DataSourceConnectionsService;
  const scheduleRefresh = jest.fn();
  const scheduler = {
    scheduleRefresh,
  } as unknown as RefreshSchedulerService;

  const service = new DataSourceOAuthService(
    redis,
    tenantContext,
    providerClient,
    connections,
    scheduler,
  );
  return {
    service,
    store,
    tenantContext,
    buildAuthorizeUrl,
    exchangeCode,
    resolveIdentity,
    upsertConnection,
    scheduleRefresh,
  };
}

describe('DataSourceOAuthService (fluxo de duas pernas)', () => {
  it('begin (Google): guarda o fluxo com PKCE e o tenant de origem', async () => {
    const { service, store, tenantContext, buildAuthorizeUrl } = build();

    const { authorizeUrl } = await tenantContext.run(PRINCIPAL, () =>
      service.beginAuthorization('gsc'),
    );

    expect(authorizeUrl).toContain('challenge=');
    const flow = parseFlow(store, flowState(store));
    expect(flow.tenantId).toBe('tenant-A');
    expect(flow.provider).toBe('gsc');
    expect(flow.codeVerifier).toEqual(expect.any(String));
    // buildAuthorizeUrl recebeu um code_challenge (PKCE ligado no Google).
    expect(buildAuthorizeUrl.mock.calls[0][1].codeChallenge).toEqual(
      expect.any(String),
    );
  });

  it('begin (Meta): sem PKCE (nenhum codeVerifier no fluxo)', async () => {
    const { service, store, tenantContext, buildAuthorizeUrl } = build();

    await tenantContext.run(PRINCIPAL, () =>
      service.beginAuthorization('meta_ads'),
    );

    const flow = parseFlow(store, flowState(store));
    expect(flow.codeVerifier).toBeUndefined();
    expect(buildAuthorizeUrl.mock.calls[0][1].codeChallenge).toBeUndefined();
  });

  it('complete: grava a conexao SOB o tenant do fluxo e agenda o refresh', async () => {
    const {
      service,
      store,
      tenantContext,
      exchangeCode,
      resolveIdentity,
      upsertConnection,
      scheduleRefresh,
    } = build();
    // 1a perna para popular o fluxo.
    await tenantContext.run(PRINCIPAL, () => service.beginAuthorization('gsc'));
    const state = flowState(store);

    const expiresAt = new Date(Date.now() + 3600_000);
    exchangeCode.mockResolvedValue({
      accessToken: 'AT',
      refreshToken: 'RT',
      expiresAt,
      scope: 'webmasters.readonly',
    });
    resolveIdentity.mockResolvedValue({
      accountId: 'site-123',
      accountName: 'meusite.com',
    });
    upsertConnection.mockResolvedValue({
      id: 'conn-1',
      status: 'active',
      externalAccountName: 'meusite.com',
    });

    // 2a perna roda SEM contexto de request (callback @Public).
    const summary = await service.completeAuthorization(state, 'auth-code');

    expect(summary.connectionId).toBe('conn-1');
    // Tenant vem do fluxo (Redis), nao de contexto/query.
    expect(upsertConnection).toHaveBeenCalledWith(
      'tenant-A',
      expect.objectContaining({
        provider: 'gsc',
        externalAccountId: 'site-123',
        createdBy: 'user-1',
      }),
      { accessToken: 'AT', refreshToken: 'RT' },
    );
    expect(scheduleRefresh).toHaveBeenCalledWith(
      'tenant-A',
      'conn-1',
      expect.any(Date),
    );
    // Fluxo consumido (single-use).
    expect(store.has(`ds:oauth:flow:${state}`)).toBe(false);
  });

  it('complete: state desconhecido => rejeitado (anti-CSRF)', async () => {
    const { service } = build();
    await expect(
      service.completeAuthorization('state-forjado', 'code'),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('complete: reuso do mesmo state => rejeitado (single-use)', async () => {
    const {
      service,
      store,
      tenantContext,
      exchangeCode,
      resolveIdentity,
      upsertConnection,
    } = build();
    await tenantContext.run(PRINCIPAL, () => service.beginAuthorization('gsc'));
    const state = flowState(store);
    exchangeCode.mockResolvedValue({
      accessToken: 'AT',
      refreshToken: 'RT',
      expiresAt: new Date(Date.now() + 3600_000),
      scope: null,
    });
    resolveIdentity.mockResolvedValue({ accountId: 'a', accountName: 'b' });
    upsertConnection.mockResolvedValue({
      id: 'conn-1',
      status: 'active',
      externalAccountName: 'b',
    });

    await service.completeAuthorization(state, 'code');
    await expect(
      service.completeAuthorization(state, 'code'),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});
