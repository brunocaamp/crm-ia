'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';

import { sidebarItemClass } from '@/components/ui/sidebar-item';
import type { NavItem } from '@/lib/rbac';
import { NAV_ICONS } from './nav-icons';

// Recebe SO os itens permitidos (ja filtrados por papel no servidor). Renderiza
// como <Link> (nav = ancora, nao botao) reaproveitando o estilo do design
// system; realce da rota ativa via usePathname + aria-current.
export function SidebarNav({ items }: { items: NavItem[] }) {
  const pathname = usePathname();

  return (
    <nav className="flex flex-col gap-1" aria-label="Navegacao principal">
      {items.map((item) => {
        const Icon = NAV_ICONS[item.iconName];
        const active = item.href === '/' ? pathname === '/' : pathname.startsWith(item.href);
        return (
          <Link
            key={item.key}
            href={item.href}
            aria-current={active ? 'page' : undefined}
            className={sidebarItemClass}
          >
            <Icon className="size-4 shrink-0" aria-hidden="true" />
            <span className="flex-1 truncate text-left">{item.label}</span>
          </Link>
        );
      })}
    </nav>
  );
}
