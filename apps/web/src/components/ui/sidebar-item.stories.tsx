import type { Meta, StoryObj } from '@storybook/react-vite';
import { Bell, LayoutDashboard, Settings, Users } from 'lucide-react';

import { SidebarItem } from './sidebar-item';

const meta = {
  title: 'UI/SidebarItem',
  component: SidebarItem,
  parameters: { layout: 'centered' },
  tags: ['autodocs'],
  args: { icon: LayoutDashboard, children: 'Dashboard' },
} satisfies Meta<typeof SidebarItem>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const Active: Story = { args: { active: true } };
export const WithBadge: Story = { args: { icon: Bell, children: 'Notificacoes', badge: 8 } };
export const Disabled: Story = { args: { icon: Settings, children: 'Config', disabled: true } };

export const Sidebar: Story = {
  render: () => (
    <nav className="flex w-64 flex-col gap-1 rounded-xl border border-sidebar-border bg-sidebar p-2">
      <SidebarItem icon={LayoutDashboard} active>
        Dashboard
      </SidebarItem>
      <SidebarItem icon={Users}>Contatos</SidebarItem>
      <SidebarItem icon={Bell} badge={8}>
        Notificacoes
      </SidebarItem>
      <SidebarItem icon={Settings} disabled>
        Config
      </SidebarItem>
    </nav>
  ),
};
