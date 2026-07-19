import type { ReactNode } from 'react';

import { SidebarNav } from '@/components/shell/sidebar-nav';
import { Topbar } from '@/components/shell/topbar';
import { getCurrentTenant, verifySession } from '@/lib/dal';
import { visibleNavItems } from '@/lib/rbac';

// Shell protegido. verifySession() valida o token (redireciona p/ /login se
// invalido) e da o papel; a sidebar/palette recebem SO os itens permitidos.
export default async function AppLayout({ children }: { children: ReactNode }) {
  const user = await verifySession();
  const tenant = await getCurrentTenant();
  const items = visibleNavItems(user.role);
  const tenantName = tenant?.name ?? `Tenant ${user.tenantId.slice(0, 8)}`;

  return (
    <div className="flex min-h-full w-full">
      <aside className="hidden w-60 shrink-0 flex-col gap-4 border-r border-sidebar-border bg-sidebar p-3 md:flex">
        <div className="flex items-center gap-2 px-2 py-2">
          <span className="font-heading text-lg font-semibold">CRM IA</span>
        </div>
        <SidebarNav items={items} />
      </aside>
      <div className="flex min-w-0 flex-1 flex-col">
        <Topbar tenantName={tenantName} role={user.role} items={items} />
        <main className="flex-1 overflow-y-auto p-6">{children}</main>
      </div>
    </div>
  );
}
