import { render, screen } from '@testing-library/react';
import { LayoutDashboard } from 'lucide-react';
import { describe, expect, it } from 'vitest';
import { axe } from 'vitest-axe';

import { SidebarItem } from './sidebar-item';

describe('SidebarItem', () => {
  it('renders a button with its label', () => {
    render(<SidebarItem icon={LayoutDashboard}>Dashboard</SidebarItem>);
    expect(screen.getByRole('button', { name: 'Dashboard' })).toBeInTheDocument();
  });

  it('marks the active item with aria-current=page', () => {
    render(
      <SidebarItem icon={LayoutDashboard} active>
        Dashboard
      </SidebarItem>,
    );
    expect(screen.getByRole('button', { name: 'Dashboard' })).toHaveAttribute('aria-current', 'page');
  });

  it('has no accessibility violations', async () => {
    const { container } = render(
      <nav>
        <SidebarItem icon={LayoutDashboard} active>
          Dashboard
        </SidebarItem>
        <SidebarItem icon={LayoutDashboard} badge={3}>
          Notificacoes
        </SidebarItem>
        <SidebarItem icon={LayoutDashboard} disabled>
          Config
        </SidebarItem>
      </nav>,
    );
    expect(await axe(container)).toHaveNoViolations();
  });
});
