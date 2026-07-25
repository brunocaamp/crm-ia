import 'server-only';

import { getAccessToken } from './session';

// URL do NestJS BFF. Server-only (nao NEXT_PUBLIC): o browser nunca fala com a
// API direto — passa sempre pelo servidor Next (Server Actions/DAL/proxy).
// Exportada para o Route Handler de streaming (F1-T7), que faz fetch cru (nao
// pode usar apiFetch, que bufferiza o corpo em JSON).
export const API_BASE_URL = process.env.API_BASE_URL ?? 'http://localhost:3000';

export interface ApiResult<T> {
  ok: boolean;
  status: number;
  data: T | null;
}

type ApiFetchInit = Omit<RequestInit, 'cache'> & {
  /** Anexa o Bearer do cookie de sessao (default true). */
  auth?: boolean;
};

export async function apiFetch<T>(path: string, init: ApiFetchInit = {}): Promise<ApiResult<T>> {
  const { auth = true, headers: initHeaders, ...rest } = init;
  const headers = new Headers(initHeaders);
  if (rest.body && !headers.has('content-type')) {
    headers.set('content-type', 'application/json');
  }
  if (auth) {
    const token = await getAccessToken();
    if (token) {
      headers.set('authorization', `Bearer ${token}`);
    }
  }

  const response = await fetch(`${API_BASE_URL}${path}`, {
    ...rest,
    headers,
    cache: 'no-store',
  });

  let data: T | null = null;
  try {
    data = (await response.json()) as T;
  } catch {
    data = null;
  }
  return { ok: response.ok, status: response.status, data };
}
