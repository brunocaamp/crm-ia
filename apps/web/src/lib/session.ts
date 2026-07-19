import 'server-only';

import { cookies } from 'next/headers';

import {
  ACCESS_COOKIE,
  ACCESS_COOKIE_MAX_AGE,
  REFRESH_COOKIE,
  REFRESH_COOKIE_MAX_AGE,
} from './auth-cookies';

export interface SessionTokens {
  accessToken: string;
  refreshToken: string;
}

// Cookies httpOnly: o JS do cliente nunca ve os tokens do NestJS. Mutacao de
// cookie so acontece em Server Action / Route Handler (nunca em render RSC).
function baseCookieOptions() {
  return {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax' as const,
    path: '/',
  };
}

export async function createSession(tokens: SessionTokens): Promise<void> {
  const store = await cookies();
  store.set(ACCESS_COOKIE, tokens.accessToken, {
    ...baseCookieOptions(),
    maxAge: ACCESS_COOKIE_MAX_AGE,
  });
  store.set(REFRESH_COOKIE, tokens.refreshToken, {
    ...baseCookieOptions(),
    maxAge: REFRESH_COOKIE_MAX_AGE,
  });
}

// Limpa a sessao e devolve o refresh token (para o caller revogar na API).
export async function clearSession(): Promise<{ refreshToken?: string }> {
  const store = await cookies();
  const refreshToken = store.get(REFRESH_COOKIE)?.value;
  store.delete(ACCESS_COOKIE);
  store.delete(REFRESH_COOKIE);
  return { refreshToken };
}

export async function getAccessToken(): Promise<string | undefined> {
  return (await cookies()).get(ACCESS_COOKIE)?.value;
}
