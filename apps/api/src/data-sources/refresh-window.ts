import type { DataSourceProviderConfig } from './providers';
import type { ProviderTokens } from './provider-oauth.client';

const DAY_MS = 24 * 60 * 60 * 1000;
const META_RENEW_LEAD_MS = 7 * DAY_MS; // renova 7d antes de expirar
const META_FALLBACK_MS = 50 * DAY_MS; // long-lived ~60d se o provedor omitir
const GOOGLE_KEEPALIVE_MS = DAY_MS; // valida o refresh_token todo dia
const MIN_LEAD_MS = 60 * 1000; // nunca agenda no passado imediato

// Quando o job de refresh deve renovar. Meta: bem antes da expiracao do
// long-lived (nao ha refresh_token). Google: keepalive diario — a renovacao em
// si e barata e detecta revogacao do refresh_token cedo (dispara alerta).
export function computeRefreshAt(
  config: DataSourceProviderConfig,
  tokens: ProviderTokens,
  now: Date = new Date(),
): Date {
  const floor = new Date(now.getTime() + MIN_LEAD_MS);
  if (config.family === 'meta') {
    const base = tokens.expiresAt
      ? new Date(tokens.expiresAt.getTime() - META_RENEW_LEAD_MS)
      : new Date(now.getTime() + META_FALLBACK_MS);
    return base.getTime() < floor.getTime() ? floor : base;
  }
  return new Date(now.getTime() + GOOGLE_KEEPALIVE_MS);
}
