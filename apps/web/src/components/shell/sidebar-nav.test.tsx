import { render, screen } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { axe } from 'vitest-axe';

import { Role, visibleNavItems } from '@/lib/rbac';
import { SidebarNav } from './sidebar-nav';

// usePathname exige contexto de router; next/link idem — mockados p/ renderizar
// como ancora simples e fixar a rota ativa em "/".
vi.mock('next/navigation', () => ({ usePathname: () => '/' }));
vi.mock('next/link', () => ({
  default: ({ children, ...rest }: ComponentProps<'a'>) => <a {...rest}>{children}</a>,
}));

describe('SidebarNav (RBAC)', () => {
  it('hides restricted modules for a plain user', () => {
    render(<SidebarNav items={visibleNavItems(Role.USER)} />);
    expect(screen.getByRole('link', { name: /dashboard/i })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /kanban/i })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /automacoes/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /admin/i })).not.toBeInTheDocument();
  });

  it('shows every module for an admin', () => {
    render(<SidebarNav items={visibleNavItems(Role.ADMIN)} />);
    expect(screen.getByRole('link', { name: /automacoes/i })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /admin/i })).toBeInTheDocument();
  });

  it('marks the active route with aria-current=page', () => {
    render(<SidebarNav items={visibleNavItems(Role.USER)} />);
    expect(screen.getByRole('link', { name: /dashboard/i })).toHaveAttribute(
      'aria-current',
      'page',
    );
  });

  it('has no accessibility violations', async () => {
    const { container } = render(
      <nav>
        <SidebarNav items={visibleNavItems(Role.ADMIN)} />
      </nav>,
    );
    expect(await axe(container)).toHaveNoViolations();
  });
});
