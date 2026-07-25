import { createHash, randomBytes } from 'node:crypto';

// Provedores de fonte de dados (F2-T1). SOMENTE leitura nesta fase — os escopos
// abaixo sao todos read-only; nenhuma escrita nas plataformas.
export type DataSourceProvider =
  'meta_ads' | 'google_ads' | 'instagram_insights' | 'gsc';

export const DATA_SOURCE_PROVIDERS: readonly DataSourceProvider[] = [
  'meta_ads',
  'google_ads',
  'instagram_insights',
  'gsc',
] as const;

export function isDataSourceProvider(v: string): v is DataSourceProvider {
  return (DATA_SOURCE_PROVIDERS as readonly string[]).includes(v);
}

// Meta renova por RE-EXCHANGE do long-lived (nao ha refresh_token); Google usa
// refresh_token padrao. O scheduler escolhe o caminho por esta estrategia.
export type RefreshStrategy = 'refresh_token' | 'fb_exchange';

export type ProviderFamily = 'meta' | 'google';

export interface DataSourceProviderConfig {
  provider: DataSourceProvider;
  family: ProviderFamily;
  authorizeUrl: string;
  tokenUrl: string;
  scopes: string[];
  usesPkce: boolean;
  refreshStrategy: RefreshStrategy;
}

const META_GRAPH_VERSION = 'v21.0';
const META_AUTHORIZE = `https://www.facebook.com/${META_GRAPH_VERSION}/dialog/oauth`;
const META_TOKEN = `https://graph.facebook.com/${META_GRAPH_VERSION}/oauth/access_token`;
const GOOGLE_AUTHORIZE = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN = 'https://oauth2.googleapis.com/token';

// Registro estatico dos provedores. Escopos read-only por design (fora de
// escopo: qualquer permissao de escrita). Novo provedor = nova entrada aqui.
const CONFIGS: Record<DataSourceProvider, DataSourceProviderConfig> = {
  meta_ads: {
    provider: 'meta_ads',
    family: 'meta',
    authorizeUrl: META_AUTHORIZE,
    tokenUrl: META_TOKEN,
    scopes: ['ads_read', 'read_insights'],
    usesPkce: false,
    refreshStrategy: 'fb_exchange',
  },
  instagram_insights: {
    provider: 'instagram_insights',
    family: 'meta',
    authorizeUrl: META_AUTHORIZE,
    tokenUrl: META_TOKEN,
    scopes: [
      'instagram_basic',
      'instagram_manage_insights',
      'pages_read_engagement',
      'read_insights',
    ],
    usesPkce: false,
    refreshStrategy: 'fb_exchange',
  },
  google_ads: {
    provider: 'google_ads',
    family: 'google',
    authorizeUrl: GOOGLE_AUTHORIZE,
    tokenUrl: GOOGLE_TOKEN,
    scopes: ['https://www.googleapis.com/auth/adwords'],
    usesPkce: true,
    refreshStrategy: 'refresh_token',
  },
  gsc: {
    provider: 'gsc',
    family: 'google',
    authorizeUrl: GOOGLE_AUTHORIZE,
    tokenUrl: GOOGLE_TOKEN,
    scopes: ['https://www.googleapis.com/auth/webmasters.readonly'],
    usesPkce: true,
    refreshStrategy: 'refresh_token',
  },
};

export function providerConfig(
  provider: DataSourceProvider,
): DataSourceProviderConfig {
  return CONFIGS[provider];
}

export interface ProviderClientCredentials {
  clientId: string;
  clientSecret: string;
}

// Client id/secret por familia, SEMPRE do ambiente (nunca no codigo). Lanca se
// a familia nao estiver configurada — falha fechada (sem client, sem OAuth).
export function providerClientCredentials(
  family: ProviderFamily,
): ProviderClientCredentials {
  if (family === 'meta') {
    const clientId = process.env.META_APP_ID;
    const clientSecret = process.env.META_APP_SECRET;
    if (!clientId || !clientSecret) {
      throw new Error('META_APP_ID/META_APP_SECRET nao configurados');
    }
    return { clientId, clientSecret };
  }
  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    throw new Error('GOOGLE_CLIENT_ID/GOOGLE_CLIENT_SECRET nao configurados');
  }
  return { clientId, clientSecret };
}

// ------------------------------------------------------------------ PKCE/state

function b64url(raw: Buffer): string {
  return raw.toString('base64url');
}

export interface PkcePair {
  verifier: string;
  challenge: string;
}

// PKCE S256 (mesmo esquema do OAuth do MCP host, F1-T5).
export function newPkcePair(): PkcePair {
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
}

// State opaco e imprevisivel: chave do fluxo no Redis + anti-CSRF.
export function newState(): string {
  return b64url(randomBytes(32));
}
