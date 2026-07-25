import { Injectable, Logger } from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { AxiosError } from 'axios';
import { firstValueFrom } from 'rxjs';
import {
  type DataSourceProviderConfig,
  type ProviderClientCredentials,
  providerClientCredentials,
} from './providers';

// Tokens normalizados de qualquer provedor. `refreshToken` = null quando o
// provedor nao emite (Meta renova por re-exchange do long-lived).
export interface ProviderTokens {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: Date | null;
  scope: string | null;
}

export interface ProviderIdentity {
  accountId: string | null;
  accountName: string | null;
}

// Erro de provedor SEMPRE sanitizado: nunca ecoa o corpo cru da resposta (pode
// conter token/segredo). So o status/curto — mesmo principio da F1-T1/oauth.py.
export class DataSourceProviderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DataSourceProviderError';
  }
}

const META_GRAPH = 'https://graph.facebook.com/v21.0';
const GSC_SITES_URL = 'https://www.googleapis.com/webmasters/v3/sites';

interface RawTokenResponse {
  access_token?: unknown;
  refresh_token?: unknown;
  expires_in?: unknown;
  scope?: unknown;
  token_type?: unknown;
}

// Cliente HTTP dos fluxos OAuth (F2-T1). Toda I/O passa pelo HttpService
// injetado — os testes mockam com um HttpService fake, sem AS real.
@Injectable()
export class ProviderOAuthClient {
  private readonly logger = new Logger(ProviderOAuthClient.name);

  constructor(private readonly http: HttpService) {}

  buildAuthorizeUrl(
    config: DataSourceProviderConfig,
    params: { redirectUri: string; state: string; codeChallenge?: string },
  ): string {
    const creds = providerClientCredentials(config.family);
    const query = new URLSearchParams({
      response_type: 'code',
      client_id: creds.clientId,
      redirect_uri: params.redirectUri,
      state: params.state,
      scope: config.scopes.join(' '),
    });
    if (config.family === 'google') {
      // offline + consent = garante refresh_token (senao o Google so devolve na
      // 1a autorizacao). PKCE S256 protege o code em transito.
      query.set('access_type', 'offline');
      query.set('prompt', 'consent');
      query.set('include_granted_scopes', 'true');
    }
    if (config.usesPkce && params.codeChallenge) {
      query.set('code_challenge', params.codeChallenge);
      query.set('code_challenge_method', 'S256');
    }
    return `${config.authorizeUrl}?${query.toString()}`;
  }

  // Troca o authorization code por tokens. Meta: apos o code, troca o token
  // curto por um long-lived (~60d) — o unico que faz sentido guardar.
  async exchangeCode(
    config: DataSourceProviderConfig,
    params: { code: string; redirectUri: string; codeVerifier?: string },
  ): Promise<ProviderTokens> {
    const creds = providerClientCredentials(config.family);
    if (config.family === 'meta') {
      const short = await this.metaTokenRequest(config, {
        client_id: creds.clientId,
        client_secret: creds.clientSecret,
        redirect_uri: params.redirectUri,
        code: params.code,
      });
      return this.metaExchangeLongLived(config, creds, short.accessToken);
    }
    return this.googleTokenRequest(config, {
      grant_type: 'authorization_code',
      code: params.code,
      redirect_uri: params.redirectUri,
      client_id: creds.clientId,
      client_secret: creds.clientSecret,
      ...(params.codeVerifier ? { code_verifier: params.codeVerifier } : {}),
    });
  }

  // Renova tokens. Meta: re-exchange do long-lived atual (devolve novo ~60d).
  // Google: grant refresh_token (o refresh_token em si persiste).
  async refreshTokens(
    config: DataSourceProviderConfig,
    current: { accessToken: string; refreshToken: string | null },
  ): Promise<ProviderTokens> {
    const creds = providerClientCredentials(config.family);
    if (config.refreshStrategy === 'fb_exchange') {
      return this.metaExchangeLongLived(config, creds, current.accessToken);
    }
    if (!current.refreshToken) {
      throw new DataSourceProviderError('sem refresh_token para renovar');
    }
    const refreshed = await this.googleTokenRequest(config, {
      grant_type: 'refresh_token',
      refresh_token: current.refreshToken,
      client_id: creds.clientId,
      client_secret: creds.clientSecret,
    });
    // O Google normalmente nao reenvia o refresh_token: preserva o atual.
    return {
      ...refreshed,
      refreshToken: refreshed.refreshToken ?? current.refreshToken,
    };
  }

  // Identidade da conta conectada (best-effort). Falha aqui NAO quebra o
  // connect — degrada para {null,null} com log (nao e catch silencioso).
  async resolveIdentity(
    config: DataSourceProviderConfig,
    accessToken: string,
  ): Promise<ProviderIdentity> {
    try {
      if (config.family === 'meta') {
        const data = await this.getJson<{ id?: string; name?: string }>(
          `${META_GRAPH}/me`,
          { params: { fields: 'id,name', access_token: accessToken } },
        );
        return { accountId: data.id ?? null, accountName: data.name ?? null };
      }
      if (config.provider === 'gsc') {
        const data = await this.getJson<{ siteEntry?: { siteUrl?: string }[] }>(
          GSC_SITES_URL,
          { headers: { Authorization: `Bearer ${accessToken}` } },
        );
        const first = data.siteEntry?.[0]?.siteUrl ?? null;
        return { accountId: first, accountName: first };
      }
      // google_ads: identidade exige developer token/customer list — deferido.
      return { accountId: null, accountName: null };
    } catch (error) {
      this.logger.warn(
        `identidade indisponivel para ${config.provider}: ${this.sanitize(error)}`,
      );
      return { accountId: null, accountName: null };
    }
  }

  // -------------------------------------------------------------- internals

  private async metaTokenRequest(
    config: DataSourceProviderConfig,
    params: Record<string, string>,
  ): Promise<ProviderTokens> {
    // Meta usa GET no /oauth/access_token, com os parametros na query.
    try {
      const resp = await firstValueFrom(
        this.http.get<RawTokenResponse>(config.tokenUrl, { params }),
      );
      return this.parseTokens(resp.data);
    } catch (error) {
      throw new DataSourceProviderError(
        `endpoint de token (meta) falhou: ${this.sanitize(error)}`,
      );
    }
  }

  private async metaExchangeLongLived(
    config: DataSourceProviderConfig,
    creds: ProviderClientCredentials,
    shortLivedToken: string,
  ): Promise<ProviderTokens> {
    return this.metaTokenRequest(config, {
      grant_type: 'fb_exchange_token',
      client_id: creds.clientId,
      client_secret: creds.clientSecret,
      fb_exchange_token: shortLivedToken,
    });
  }

  private async googleTokenRequest(
    config: DataSourceProviderConfig,
    params: Record<string, string>,
  ): Promise<ProviderTokens> {
    try {
      const body = new URLSearchParams(params);
      const resp = await firstValueFrom(
        this.http.post<RawTokenResponse>(config.tokenUrl, body, {
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        }),
      );
      return this.parseTokens(resp.data);
    } catch (error) {
      throw new DataSourceProviderError(
        `endpoint de token (google) falhou: ${this.sanitize(error)}`,
      );
    }
  }

  private async getJson<T>(
    url: string,
    options: {
      params?: Record<string, string>;
      headers?: Record<string, string>;
    },
  ): Promise<T> {
    const resp = await firstValueFrom(this.http.get<T>(url, options));
    return resp.data;
  }

  private parseTokens(body: RawTokenResponse): ProviderTokens {
    const accessToken =
      typeof body.access_token === 'string' ? body.access_token : '';
    if (!accessToken) {
      throw new DataSourceProviderError('resposta de token sem access_token');
    }
    const expiresIn =
      typeof body.expires_in === 'number'
        ? body.expires_in
        : typeof body.expires_in === 'string'
          ? Number(body.expires_in)
          : null;
    const expiresAt =
      expiresIn && Number.isFinite(expiresIn)
        ? new Date(Date.now() + expiresIn * 1000)
        : null;
    return {
      accessToken,
      refreshToken:
        typeof body.refresh_token === 'string' ? body.refresh_token : null,
      expiresAt,
      scope: typeof body.scope === 'string' ? body.scope : null,
    };
  }

  // Extrai so o status/codigo — nunca o corpo (pode conter token/segredo).
  private sanitize(error: unknown): string {
    if (error instanceof AxiosError) {
      return error.response
        ? `status ${error.response.status}`
        : 'erro de rede';
    }
    if (error instanceof DataSourceProviderError) {
      return error.message;
    }
    return 'erro desconhecido';
  }
}
