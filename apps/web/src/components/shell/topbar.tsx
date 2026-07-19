import { LogOut } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { logoutAction } from '@/lib/auth-actions';
import type { NavItem, Role } from '@/lib/rbac';
import { CommandPalette } from './command-palette';

// Server component: nome do tenant + papel, o command palette (ilha cliente) e
// o form de logout (Server Action). Sem hooks aqui.
export function Topbar({
  tenantName,
  role,
  items,
}: {
  tenantName: string;
  role: Role;
  items: NavItem[];
}) {
  return (
    <header className="flex h-14 shrink-0 items-center gap-4 border-b border-border bg-background px-4">
      <div className="flex min-w-0 items-center gap-2">
        <span className="truncate text-sm font-medium text-foreground">{tenantName}</span>
        <span className="rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground capitalize">
          {role}
        </span>
      </div>
      <div className="flex flex-1 justify-center">
        <CommandPalette items={items} />
      </div>
      <form action={logoutAction}>
        <Button type="submit" variant="ghost" size="sm">
          <LogOut />
          Sair
        </Button>
      </form>
    </header>
  );
}
