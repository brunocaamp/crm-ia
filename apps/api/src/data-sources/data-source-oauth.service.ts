import {
  BadRequestException,
  Inject,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import type Redis from 'ioredis';
import { REDIS_CLIENT } from '../redis/redis.module';
import { TenantContextService } from '../context/tenant-context.service';
import { DataSourceConnectionsService } from './data-source-connections.service';
import { ProviderOAuthClient } from './provider-oauth.client';
import { RefreshSchedulerService } from './refresh-scheduler.service';
import { computeRefreshAt } from './refresh-window';
import {
  type DataSourceProvider,
  newPkcePair,
  newState,
  providerConfig,
} from './providers';

const FLOW_TTL_SECONDS = 600; // 10 min para o humano consentir
const FLOW_KEY_PREFIX = 'ds:oauth:flow:';

function redirectUri(): string {
  return (
    process.env.DATA_SOURCE_OAUTH_REDIRECT_URI ??
    'http://localhost:3000/data-sources/oauth/callback'
  );
}

// Estado do fluxo guardado no Redis sob a chave `state`. Carrega o tenant/user
// que ORIGINOU a autorizacao — o callback (que e @Public) recupera o tenant
// daqui, nunca de um JWT. `codeVerifier` so existe para provedores com PKCE.
interface OAuthFlowState {
  tenantId: string;
  userId: string;
  provider: DataSourceProvider;
  codeVerifier?: string;
}

export interface AuthorizationStart {
  authorizeUrl: string;
}

export interface ConnectionSummary {
  connectionId: string;
  provider: DataSourceProvider;
  status: string;
  externalAccountName: string | null;
}

// Fluxo OAuth de duas pernas (F2-T1), espelhando o MCP host da F1-T5. A 1a
// perna (begin) roda no request do humano (tenant do contexto); a 2a (callback)
// roda sem JWT e recupera o tenant do `state`. O `state` e single-use
// (deletado ao consumir) e imprevisivel — anti-CSRF.
@Injectable()
export class DataSourceOAuthService {
  constructor(
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    private readonly tenantContext: TenantContextService,
    private readonly providerClient: ProviderOAuthClient,
    private readonly connections: DataSourceConnectionsService,
    private readonly scheduler: RefreshSchedulerService,
  ) {}

  private flowKey(state: string): string {
    return `${FLOW_KEY_PREFIX}${state}`;
  }

  async beginAuthorization(
    provider: DataSourceProvider,
  ): Promise<AuthorizationStart> {
    const principal = this.tenantContext.getPrincipal();
    if (!principal) {
      throw new UnauthorizedException('Sem contexto de tenant');
    }
    const config = providerConfig(provider);
    const state = newState();
    const pkce = config.usesPkce ? newPkcePair() : undefined;

    const flow: OAuthFlowState = {
      tenantId: principal.tenantId,
      userId: principal.userId,
      provider,
      codeVerifier: pkce?.verifier,
    };
    await this.redis.set(
      this.flowKey(state),
      JSON.stringify(flow),
      'EX',
      FLOW_TTL_SECONDS,
    );

    const authorizeUrl = this.providerClient.buildAuthorizeUrl(config, {
      redirectUri: redirectUri(),
      state,
      codeChallenge: pkce?.challenge,
    });
    return { authorizeUrl };
  }

  async completeAuthorization(
    state: string,
    code: string,
  ): Promise<ConnectionSummary> {
    // Consome o fluxo: desconhecido/expirado => rejeita (anti-CSRF, single-use).
    const raw = await this.redis.get(this.flowKey(state));
    if (!raw) {
      throw new BadRequestException('state de OAuth invalido ou expirado');
    }
    await this.redis.del(this.flowKey(state));
    const flow = JSON.parse(raw) as OAuthFlowState;
    const config = providerConfig(flow.provider);

    const tokens = await this.providerClient.exchangeCode(config, {
      code,
      redirectUri: redirectUri(),
      codeVerifier: flow.codeVerifier,
    });
    const identity = await this.providerClient.resolveIdentity(
      config,
      tokens.accessToken,
    );
    const refreshAt = computeRefreshAt(config, tokens);

    // Grava SO sob o tenant do fluxo — nunca um tenant de request/query.
    const connection = await this.connections.upsertConnection(
      flow.tenantId,
      {
        provider: flow.provider,
        externalAccountId: identity.accountId,
        externalAccountName: identity.accountName,
        scopes: tokens.scope,
        tokenExpiresAt: tokens.expiresAt,
        refreshAt,
        createdBy: flow.userId,
      },
      { accessToken: tokens.accessToken, refreshToken: tokens.refreshToken },
    );

    await this.scheduler.scheduleRefresh(
      flow.tenantId,
      connection.id,
      refreshAt,
    );

    return {
      connectionId: connection.id,
      provider: flow.provider,
      status: connection.status,
      externalAccountName: connection.externalAccountName,
    };
  }
}
