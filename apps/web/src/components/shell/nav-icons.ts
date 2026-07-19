import {
  Database,
  LayoutDashboard,
  ShieldCheck,
  Sparkles,
  SquareKanban,
  Workflow,
} from 'lucide-react';
import type { ComponentType } from 'react';

import type { NavIconName } from '@/lib/rbac';

// Icones nao sao serializaveis server->client: a nav passa `iconName` (string)
// e as ilhas cliente mapeiam para o componente lucide aqui.
export const NAV_ICONS: Record<NavIconName, ComponentType<{ className?: string }>> = {
  'layout-dashboard': LayoutDashboard,
  sparkles: Sparkles,
  database: Database,
  workflow: Workflow,
  'square-kanban': SquareKanban,
  'shield-check': ShieldCheck,
};
