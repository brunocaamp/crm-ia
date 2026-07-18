// Hierarquia de papeis do RBAC. A ordem/rank vive aqui, no codigo que a aplica
// (o guard), nao no banco — a tabela `roles` e so catalogo. Rank maior herda
// tudo dos menores: Admin faz tudo que Gestor faz, e assim por diante.
export enum Role {
  ADMIN = 'admin',
  MANAGER = 'manager',
  OPERATOR = 'operator',
  USER = 'user',
}

export const ROLE_RANK: Record<Role, number> = {
  [Role.ADMIN]: 4,
  [Role.MANAGER]: 3,
  [Role.OPERATOR]: 2,
  [Role.USER]: 1,
};

export function isRole(value: unknown): value is Role {
  return typeof value === 'string' && value in ROLE_RANK;
}

// true se `actual` tem rank suficiente para satisfazer a exigencia de `required`.
export function roleSatisfies(actual: Role, required: Role): boolean {
  return ROLE_RANK[actual] >= ROLE_RANK[required];
}
