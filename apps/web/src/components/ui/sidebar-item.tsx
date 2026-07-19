import * as React from 'react';

import { cn } from '@/lib/utils';

const sidebarItemClass =
  'group/sidebar-item flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-sm font-medium text-sidebar-foreground transition-colors outline-none select-none hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:ring-3 focus-visible:ring-sidebar-ring/50 disabled:pointer-events-none disabled:opacity-50 aria-[current=page]:bg-sidebar-accent aria-[current=page]:font-semibold aria-[current=page]:text-sidebar-accent-foreground';

type SidebarItemProps = React.ComponentProps<'button'> & {
  icon?: React.ComponentType<{ className?: string }>;
  /** Marca o item como pagina atual (aria-current="page"). */
  active?: boolean;
  badge?: React.ReactNode;
};

/** Linha de navegacao da sidebar. Ativo usa aria-current="page". */
function SidebarItem({
  icon: Icon,
  active,
  badge,
  className,
  children,
  ...props
}: SidebarItemProps) {
  return (
    <button
      type="button"
      data-slot="sidebar-item"
      aria-current={active ? 'page' : undefined}
      className={cn(sidebarItemClass, className)}
      {...props}
    >
      {Icon ? <Icon className="size-4 shrink-0" aria-hidden="true" /> : null}
      <span className="flex-1 truncate text-left">{children}</span>
      {badge != null ? (
        <span className="ml-auto inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-primary px-1.5 text-xs font-semibold text-primary-foreground">
          {badge}
        </span>
      ) : null}
    </button>
  );
}

export { SidebarItem, sidebarItemClass };
