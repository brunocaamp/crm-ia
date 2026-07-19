'use server';

import { redirect } from 'next/navigation';

import { apiFetch } from './api';
import { clearSession, createSession } from './session';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface LoginState {
  error?: string;
}

// Server Action do login. Valida (UUID do tenant + campos), chama o NestJS,
// grava a sessao em cookies httpOnly e redireciona pro shell. Erro de
// credencial volta como estado (useActionState) — nunca vaza detalhe do porque.
export async function loginAction(
  _prev: LoginState | undefined,
  formData: FormData,
): Promise<LoginState> {
  const tenantId = String(formData.get('tenantId') ?? '').trim();
  const email = String(formData.get('email') ?? '').trim();
  const password = String(formData.get('password') ?? '');

  if (!UUID_RE.test(tenantId)) {
    return { error: 'Informe um ID de tenant valido (UUID).' };
  }
  if (!email || !password) {
    return { error: 'Preencha e-mail e senha.' };
  }

  const res = await apiFetch<{ accessToken: string; refreshToken: string }>('/auth/login', {
    method: 'POST',
    body: JSON.stringify({ tenantId, email, password }),
    auth: false,
  });

  if (!res.ok || !res.data) {
    return {
      error:
        res.status === 401 ? 'Credenciais invalidas.' : 'Nao foi possivel entrar. Tente novamente.',
    };
  }

  await createSession(res.data);
  redirect('/');
}

export async function logoutAction(): Promise<void> {
  const { refreshToken } = await clearSession();
  if (refreshToken) {
    // Revoga o refresh token no Redis da API (logout de verdade). Best-effort:
    // a sessao local ja foi limpa acima independentemente do resultado.
    await apiFetch('/auth/logout', {
      method: 'POST',
      body: JSON.stringify({ refreshToken }),
      auth: false,
    });
  }
  redirect('/login');
}
