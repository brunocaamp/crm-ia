import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { Role, visibleNavItems } from '@/lib/rbac';
import { CommandPalette } from './command-palette';

const push = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }));

describe('CommandPalette', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('opens on Ctrl/Cmd+K and lists only permitted modules', () => {
    render(<CommandPalette items={visibleNavItems(Role.USER)} />);
    fireEvent.keyDown(document.body, { key: 'k', ctrlKey: true });

    expect(screen.getByRole('textbox', { name: /buscar modulo/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /dashboard/i })).toBeInTheDocument();
    // Item restrito nao aparece nem na paleta.
    expect(screen.queryByRole('button', { name: /^admin$/i })).not.toBeInTheDocument();
  });

  it('filters by query and navigates on click', () => {
    render(<CommandPalette items={visibleNavItems(Role.ADMIN)} />);
    fireEvent.keyDown(document.body, { key: 'k', metaKey: true });

    const input = screen.getByRole('textbox', { name: /buscar modulo/i });
    fireEvent.change(input, { target: { value: 'admin' } });

    fireEvent.click(screen.getByRole('button', { name: /^admin$/i }));
    expect(push).toHaveBeenCalledWith('/admin');
  });
});
