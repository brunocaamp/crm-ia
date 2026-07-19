import { beforeEach, describe, expect, it, vi } from 'vitest';

const apiFetch = vi.fn();
const createSession = vi.fn();
const clearSession = vi.fn();
const redirect = vi.fn();

vi.mock('./api', () => ({
  apiFetch: (...args: unknown[]) => apiFetch(...args),
}));
vi.mock('./session', () => ({
  createSession: (...args: unknown[]) => createSession(...args),
  clearSession: (...args: unknown[]) => clearSession(...args),
}));
vi.mock('next/navigation', () => ({
  redirect: (...args: unknown[]) => redirect(...args),
}));

import { loginAction, logoutAction } from './auth-actions';

const VALID_TENANT = '11111111-1111-4111-8111-111111111111';

function form(fields: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [key, value] of Object.entries(fields)) {
    fd.set(key, value);
  }
  return fd;
}

describe('loginAction', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('rejects an invalid tenant UUID without calling the API', async () => {
    const result = await loginAction(
      undefined,
      form({ tenantId: 'not-a-uuid', email: 'a@b.com', password: 'x' }),
    );
    expect(result.error).toBeTruthy();
    expect(apiFetch).not.toHaveBeenCalled();
    expect(createSession).not.toHaveBeenCalled();
  });

  it('stores the session and redirects to the shell on success', async () => {
    apiFetch.mockResolvedValue({
      ok: true,
      status: 200,
      data: { accessToken: 'access-x', refreshToken: 'refresh-y' },
    });

    await loginAction(
      undefined,
      form({ tenantId: VALID_TENANT, email: 'a@b.com', password: 'secret' }),
    );

    expect(apiFetch).toHaveBeenCalledWith(
      '/auth/login',
      expect.objectContaining({ method: 'POST', auth: false }),
    );
    expect(createSession).toHaveBeenCalledWith({
      accessToken: 'access-x',
      refreshToken: 'refresh-y',
    });
    expect(redirect).toHaveBeenCalledWith('/');
  });

  it('returns an error and keeps the session on invalid credentials (401)', async () => {
    apiFetch.mockResolvedValue({ ok: false, status: 401, data: null });

    const result = await loginAction(
      undefined,
      form({ tenantId: VALID_TENANT, email: 'a@b.com', password: 'wrong' }),
    );

    expect(result.error).toMatch(/invalidas/i);
    expect(createSession).not.toHaveBeenCalled();
    expect(redirect).not.toHaveBeenCalled();
  });
});

describe('logoutAction', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('revokes the refresh token, clears the session and redirects to login', async () => {
    clearSession.mockResolvedValue({ refreshToken: 'refresh-y' });
    apiFetch.mockResolvedValue({ ok: true, status: 204, data: null });

    await logoutAction();

    expect(clearSession).toHaveBeenCalled();
    expect(apiFetch).toHaveBeenCalledWith(
      '/auth/logout',
      expect.objectContaining({ method: 'POST', auth: false }),
    );
    expect(redirect).toHaveBeenCalledWith('/login');
  });
});
