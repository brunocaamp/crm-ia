import { describe, expect, it } from 'vitest';

import { Role, roleSatisfies, visibleNavItems } from './rbac';

describe('rbac', () => {
  it('roleSatisfies respects the hierarchy', () => {
    expect(roleSatisfies(Role.ADMIN, Role.USER)).toBe(true);
    expect(roleSatisfies(Role.OPERATOR, Role.OPERATOR)).toBe(true);
    expect(roleSatisfies(Role.USER, Role.ADMIN)).toBe(false);
    expect(roleSatisfies(Role.OPERATOR, Role.MANAGER)).toBe(false);
  });

  it('hides restricted modules for a plain user', () => {
    const keys = visibleNavItems(Role.USER).map((item) => item.key);
    expect(keys).toContain('dashboard');
    expect(keys).toContain('ia');
    expect(keys).toContain('kanban');
    expect(keys).not.toContain('automacoes'); // operator+
    expect(keys).not.toContain('admin'); // admin only
  });

  it('shows automacoes for an operator but still hides admin', () => {
    const keys = visibleNavItems(Role.OPERATOR).map((item) => item.key);
    expect(keys).toContain('automacoes');
    expect(keys).not.toContain('admin');
  });

  it('shows every module for an admin', () => {
    const keys = visibleNavItems(Role.ADMIN).map((item) => item.key);
    expect(keys).toEqual(
      expect.arrayContaining(['dashboard', 'ia', 'dados', 'automacoes', 'kanban', 'admin']),
    );
  });
});
