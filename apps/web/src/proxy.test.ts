import { NextRequest } from 'next/server';
import { describe, expect, it } from 'vitest';

import { ACCESS_COOKIE } from './lib/auth-cookies';
import proxy from './proxy';

function makeRequest(path: string, options?: { authed?: boolean }): NextRequest {
  const req = new NextRequest(new URL(`http://localhost${path}`));
  if (options?.authed) {
    req.cookies.set(ACCESS_COOKIE, 'some-token');
  }
  return req;
}

describe('proxy (route protection)', () => {
  it('redirects an unauthenticated user from a protected route to /login', () => {
    const res = proxy(makeRequest('/ia'));
    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toContain('/login');
  });

  it('lets an unauthenticated user reach /login', () => {
    const res = proxy(makeRequest('/login'));
    expect(res.headers.get('location')).toBeNull();
  });

  it('redirects an authenticated user away from /login to the shell', () => {
    const res = proxy(makeRequest('/login', { authed: true }));
    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toMatch(/\/$/);
  });

  it('lets an authenticated user reach a protected route', () => {
    const res = proxy(makeRequest('/', { authed: true }));
    expect(res.headers.get('location')).toBeNull();
  });
});
