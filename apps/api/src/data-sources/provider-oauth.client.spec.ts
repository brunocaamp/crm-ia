import { HttpService } from '@nestjs/axios';
import { AxiosError } from 'axios';
import { of, throwError } from 'rxjs';
import {
  DataSourceProviderError,
  ProviderOAuthClient,
} from './provider-oauth.client';
import { providerConfig } from './providers';

// Constroi um HttpService fake cujo get/post sao jest.fn controlaveis.
function fakeHttp(overrides: { get?: jest.Mock; post?: jest.Mock }): {
  http: HttpService;
  get: jest.Mock;
  post: jest.Mock;
} {
  const get = overrides.get ?? jest.fn(() => of({ data: {} }));
  const post = overrides.post ?? jest.fn(() => of({ data: {} }));
  return { http: { get, post } as unknown as HttpService, get, post };
}

describe('ProviderOAuthClient', () => {
  const originalEnv = { ...process.env };
  beforeAll(() => {
    process.env.META_APP_ID = 'meta-app';
    process.env.META_APP_SECRET = 'meta-secret';
    process.env.GOOGLE_CLIENT_ID = 'google-client';
    process.env.GOOGLE_CLIENT_SECRET = 'google-secret';
  });
  afterAll(() => {
    process.env = { ...originalEnv };
  });

  describe('buildAuthorizeUrl', () => {
    it('Google: escopo read-only, PKCE S256 e offline/consent', () => {
      const { http } = fakeHttp({});
      const client = new ProviderOAuthClient(http);
      const url = client.buildAuthorizeUrl(providerConfig('gsc'), {
        redirectUri: 'https://app/cb',
        state: 'st4te',
        codeChallenge: 'chal',
      });
      const parsed = new URL(url);
      expect(parsed.origin + parsed.pathname).toBe(
        'https://accounts.google.com/o/oauth2/v2/auth',
      );
      expect(parsed.searchParams.get('scope')).toBe(
        'https://www.googleapis.com/auth/webmasters.readonly',
      );
      expect(parsed.searchParams.get('code_challenge')).toBe('chal');
      expect(parsed.searchParams.get('code_challenge_method')).toBe('S256');
      expect(parsed.searchParams.get('access_type')).toBe('offline');
      expect(parsed.searchParams.get('state')).toBe('st4te');
    });

    it('Meta: escopos de leitura, sem PKCE', () => {
      const { http } = fakeHttp({});
      const client = new ProviderOAuthClient(http);
      const url = client.buildAuthorizeUrl(providerConfig('meta_ads'), {
        redirectUri: 'https://app/cb',
        state: 's',
      });
      const parsed = new URL(url);
      expect(parsed.searchParams.get('scope')).toBe('ads_read read_insights');
      expect(parsed.searchParams.get('code_challenge')).toBeNull();
    });
  });

  describe('exchangeCode', () => {
    it('Meta troca o code por token curto e depois por long-lived (~60d)', async () => {
      const get = jest.fn(
        (_url: string, config: { params: Record<string, string> }) => {
          if (config.params.grant_type === 'fb_exchange_token') {
            return of({
              data: { access_token: 'long-lived', expires_in: 5184000 },
            });
          }
          return of({ data: { access_token: 'short-lived' } });
        },
      );
      const { http } = fakeHttp({ get });
      const client = new ProviderOAuthClient(http);

      const tokens = await client.exchangeCode(providerConfig('meta_ads'), {
        code: 'auth-code',
        redirectUri: 'https://app/cb',
      });

      expect(tokens.accessToken).toBe('long-lived');
      expect(tokens.expiresAt).toBeInstanceOf(Date);
      // 2 chamadas: code->curto, curto->long-lived.
      expect(get).toHaveBeenCalledTimes(2);
      const second = get.mock.calls[1][1];
      expect(second.params.grant_type).toBe('fb_exchange_token');
      expect(second.params.fb_exchange_token).toBe('short-lived');
    });

    it('Google posta form com code + code_verifier e recebe refresh_token', async () => {
      let sentBody: URLSearchParams | undefined;
      const post = jest.fn((_url: string, body: URLSearchParams) => {
        sentBody = body;
        return of({
          data: {
            access_token: 'AT',
            refresh_token: 'RT',
            expires_in: 3600,
            scope: 'https://www.googleapis.com/auth/webmasters.readonly',
          },
        });
      });
      const { http } = fakeHttp({ post });
      const client = new ProviderOAuthClient(http);

      const tokens = await client.exchangeCode(providerConfig('gsc'), {
        code: 'auth-code',
        redirectUri: 'https://app/cb',
        codeVerifier: 'verifier',
      });

      expect(tokens.accessToken).toBe('AT');
      expect(tokens.refreshToken).toBe('RT');
      expect(sentBody?.get('grant_type')).toBe('authorization_code');
      expect(sentBody?.get('code')).toBe('auth-code');
      expect(sentBody?.get('code_verifier')).toBe('verifier');
    });
  });

  describe('refreshTokens', () => {
    it('Meta renova por re-exchange do long-lived (fb_exchange_token)', async () => {
      let sentParams: Record<string, string> | undefined;
      const get = jest.fn(
        (_url: string, config: { params: Record<string, string> }) => {
          sentParams = config.params;
          return of({
            data: { access_token: 'renovado', expires_in: 5184000 },
          });
        },
      );
      const { http } = fakeHttp({ get });
      const client = new ProviderOAuthClient(http);

      const tokens = await client.refreshTokens(providerConfig('meta_ads'), {
        accessToken: 'atual-long-lived',
        refreshToken: null,
      });

      expect(tokens.accessToken).toBe('renovado');
      expect(sentParams?.grant_type).toBe('fb_exchange_token');
      expect(sentParams?.fb_exchange_token).toBe('atual-long-lived');
    });

    it('Google renova via grant refresh_token e preserva o refresh_token atual', async () => {
      let sentBody: URLSearchParams | undefined;
      const post = jest.fn((_url: string, body: URLSearchParams) => {
        sentBody = body;
        return of({ data: { access_token: 'novo-AT', expires_in: 3600 } });
      });
      const { http } = fakeHttp({ post });
      const client = new ProviderOAuthClient(http);

      const tokens = await client.refreshTokens(providerConfig('google_ads'), {
        accessToken: 'AT-velho',
        refreshToken: 'RT-persistente',
      });

      expect(tokens.accessToken).toBe('novo-AT');
      // Google nao reenvia refresh_token: mantem o atual.
      expect(tokens.refreshToken).toBe('RT-persistente');
      expect(sentBody?.get('grant_type')).toBe('refresh_token');
      expect(sentBody?.get('refresh_token')).toBe('RT-persistente');
    });
  });

  it('sanitiza erro do provedor: nunca vaza o corpo cru (so o status)', async () => {
    const leaky = new AxiosError(
      'boom',
      'ERR_BAD_REQUEST',
      undefined,
      undefined,
      {
        status: 400,
        data: { access_token: 'segredo-que-nao-pode-vazar' },
      } as never,
    );
    const get = jest.fn(() => throwError(() => leaky));
    const { http } = fakeHttp({ get });
    const client = new ProviderOAuthClient(http);

    const promise = client.exchangeCode(providerConfig('meta_ads'), {
      code: 'x',
      redirectUri: 'https://app/cb',
    });
    await expect(promise).rejects.toBeInstanceOf(DataSourceProviderError);
    await expect(promise).rejects.toThrow(/status 400/);
    await expect(promise).rejects.not.toThrow(/segredo-que-nao-pode-vazar/);
  });
});
