'use client';

import { Dialog } from '@base-ui/react/dialog';
import { Command, Search } from 'lucide-react';
import { useRouter } from 'next/navigation';
import * as React from 'react';

import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';
import type { NavItem } from '@/lib/rbac';
import { NAV_ICONS } from './nav-icons';

// Command palette basico (⌘K/Ctrl+K). Recebe SO os itens permitidos (mesmo RBAC
// da sidebar). base-ui Dialog cuida de foco/Esc/a11y; a filtragem + navegacao
// por ↑/↓/Enter e propria. Sem dep nova (nao usa cmdk).
export function CommandPalette({ items }: { items: NavItem[] }) {
  const router = useRouter();
  const [open, setOpen] = React.useState(false);
  const [query, setQuery] = React.useState('');
  const [activeIndex, setActiveIndex] = React.useState(0);

  const filtered = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? items.filter((item) => item.label.toLowerCase().includes(q)) : items;
  }, [items, query]);

  React.useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        // Reset de query/highlight faz parte do callback do listener (padrao
        // "subscribe"), nao do corpo do efeito — sem cascading render.
        setQuery('');
        setActiveIndex(0);
        setOpen((value) => !value);
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  function openPalette() {
    setQuery('');
    setActiveIndex(0);
    setOpen(true);
  }

  function onQueryChange(value: string) {
    setQuery(value);
    setActiveIndex(0);
  }

  function navigate(item: NavItem | undefined) {
    if (!item) return;
    setOpen(false);
    setQuery('');
    router.push(item.href);
  }

  function onInputKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActiveIndex((index) => Math.min(index + 1, filtered.length - 1));
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActiveIndex((index) => Math.max(index - 1, 0));
    } else if (event.key === 'Enter') {
      event.preventDefault();
      navigate(filtered[activeIndex]);
    }
  }

  return (
    <>
      <button
        type="button"
        onClick={openPalette}
        className="flex h-9 w-full max-w-xs items-center gap-2 rounded-lg border border-input bg-background px-3 text-sm text-muted-foreground shadow-xs transition-colors outline-none hover:border-ring/60 focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/40"
      >
        <Search className="size-4 shrink-0" aria-hidden="true" />
        <span className="flex-1 text-left">Buscar modulo...</span>
        <kbd className="inline-flex items-center gap-0.5 rounded border border-border px-1.5 text-xs text-muted-foreground">
          <Command className="size-3" aria-hidden="true" />K
        </kbd>
      </button>

      <Dialog.Root open={open} onOpenChange={setOpen}>
        <Dialog.Portal>
          <Dialog.Backdrop className="fixed inset-0 z-50 bg-black/40" />
          <Dialog.Popup className="fixed top-24 left-1/2 z-50 w-[32rem] max-w-[calc(100vw-2rem)] -translate-x-1/2 rounded-xl border border-border bg-popover p-2 text-popover-foreground shadow-lg outline-none">
            <Dialog.Title className="sr-only">Paleta de comandos</Dialog.Title>
            <Input
              autoFocus
              value={query}
              onChange={(event) => onQueryChange(event.currentTarget.value)}
              onKeyDown={onInputKeyDown}
              placeholder="Buscar modulo..."
              aria-label="Buscar modulo"
            />
            {filtered.length === 0 ? (
              <p className="px-3 py-6 text-center text-sm text-muted-foreground">
                Nenhum modulo encontrado.
              </p>
            ) : (
              <ul
                aria-label="Modulos"
                className="mt-2 flex max-h-72 flex-col gap-1 overflow-y-auto"
              >
                {filtered.map((item, index) => {
                  const Icon = NAV_ICONS[item.iconName];
                  return (
                    <li key={item.key}>
                      <button
                        type="button"
                        onClick={() => navigate(item)}
                        onMouseEnter={() => setActiveIndex(index)}
                        aria-current={index === activeIndex ? true : undefined}
                        className={cn(
                          'flex w-full items-center gap-2.5 rounded-md px-3 py-2 text-left text-sm outline-none',
                          index === activeIndex
                            ? 'bg-accent text-accent-foreground'
                            : 'hover:bg-muted',
                        )}
                      >
                        <Icon className="size-4 shrink-0" aria-hidden="true" />
                        <span className="flex-1 truncate">{item.label}</span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
}
