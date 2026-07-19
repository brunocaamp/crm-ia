// RBAC do frontend — espelha a hierarquia de apps/api/src/authz/role.ts.
// O papel viaja no access token e chega via /auth/me. A sidebar/command palette
// filtram por este mesmo criterio, escondendo (nao renderizando) o que o papel
// nao alcanca. Fonte de verdade de permissao continua no backend (guards).

export enum Role {
  ADMIN = 'admin',
  MANAGER = 'manager',
  OPERATOR = 'operator',
  USER = 'user',
}

const ROLE_RANK: Record<Role, number> = {
  [Role.ADMIN]: 4,
  [Role.MANAGER]: 3,
  [Role.OPERATOR]: 2,
  [Role.USER]: 1,
};

export function isRole(value: unknown): value is Role {
  return typeof value === 'string' && value in ROLE_RANK;
}

// true se `actual` tem rank suficiente para satisfazer `required` (hierarquico).
export function roleSatisfies(actual: Role, required: Role): boolean {
  return ROLE_RANK[actual] >= ROLE_RANK[required];
}

export type NavIconName =
  'layout-dashboard' | 'sparkles' | 'database' | 'workflow' | 'square-kanban' | 'shield-check';

export interface NavItem {
  key: string;
  label: string;
  href: string;
  iconName: NavIconName;
  /** Papel minimo para ver o item; ausente = qualquer autenticado. */
  minRole?: Role;
}

// Modulos do shell. Dashboard/IA/Dados/Kanban = qualquer membro; Automacoes =
// operator+; Admin = admin. Da pra demonstrar o RBAC escondendo itens.
export const NAV_ITEMS: NavItem[] = [
  { key: 'dashboard', label: 'Dashboard', href: '/', iconName: 'layout-dashboard' },
  { key: 'ia', label: 'IA', href: '/ia', iconName: 'sparkles' },
  { key: 'dados', label: 'Dados', href: '/dados', iconName: 'database' },
  {
    key: 'automacoes',
    label: 'Automacoes',
    href: '/automacoes',
    iconName: 'workflow',
    minRole: Role.OPERATOR,
  },
  { key: 'kanban', label: 'Kanban', href: '/kanban', iconName: 'square-kanban' },
  { key: 'admin', label: 'Admin', href: '/admin', iconName: 'shield-check', minRole: Role.ADMIN },
];

export function visibleNavItems(role: Role): NavItem[] {
  return NAV_ITEMS.filter((item) => !item.minRole || roleSatisfies(role, item.minRole));
}
