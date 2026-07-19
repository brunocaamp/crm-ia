import 'server-only';

import { redirect } from 'next/navigation';
import { cache } from 'react';

import { apiFetch } from './api';
import { isRole, Role } from './rbac';

export interface SessionUser {
  userId: string;
  tenantId: string;
  role: Role;
}

export interface CurrentTenant {
  id: string;
  name: string;
  slug: string;
}

// Check autoritativo da sessao: valida o token chamando /auth/me (o proxy so faz
// o check otimista por presenca de cookie). Token invalido/expirado -> /login.
// cache() memoiza dentro de um mesmo render (layout + pages nao repetem a chamada).
export const verifySession = cache(async (): Promise<SessionUser> => {
  const res = await apiFetch<{ userId: string; tenantId: string; role: string }>('/auth/me');
  const data = res.ok ? res.data : null;
  if (!data || !isRole(data.role)) {
    redirect('/login');
  }
  return { userId: data.userId, tenantId: data.tenantId, role: data.role };
});

export const getCurrentTenant = cache(async (): Promise<CurrentTenant | null> => {
  const res = await apiFetch<CurrentTenant>('/tenants/current');
  return res.ok ? res.data : null;
});
