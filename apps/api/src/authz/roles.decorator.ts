import { SetMetadata } from '@nestjs/common';
import { Role } from './role';

export const ROLES_KEY = 'requiredRole';

// Exige o papel MINIMO na hierarquia. @Roles(Role.OPERATOR) => operator, manager
// e admin passam; user nao. Rota sem @Roles => basta estar autenticado.
export const Roles = (minRole: Role) => SetMetadata(ROLES_KEY, minRole);
