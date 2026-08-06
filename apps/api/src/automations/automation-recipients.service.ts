import { Injectable } from '@nestjs/common';
import { asc, eq } from 'drizzle-orm';
import { Role, isRole, roleSatisfies } from '../authz/role';
import { memberships, roles, users } from '../db/schema';
import { TenantDbService } from '../db/tenant-db.service';

export interface Recipient {
  userId: string;
  name: string;
  email: string;
  role: Role;
}

// Quem recebe o quê (F3-T6). Separado do `TenantsService` porque aquele lê o
// tenant do contexto de request e isto roda no WORKER — `tenantId` explícito,
// como o resto do caminho de execução.
//
// Isolamento por RLS em três camadas (mesma nota do `listMembers`): a policy de
// `memberships` recorta por tenant, `users` só aparece via membership do tenant
// e `roles` é catálogo global. Nenhum WHERE de tenant é necessário — nem
// confiável — aqui.
@Injectable()
export class AutomationRecipientsService {
  constructor(private readonly tenantDb: TenantDbService) {}

  async members(tenantId: string): Promise<Recipient[]> {
    const rows = await this.tenantDb.withTenant(tenantId, (tx) =>
      tx
        .select({
          userId: users.id,
          name: users.name,
          email: users.email,
          role: roles.slug,
        })
        .from(memberships)
        .innerJoin(users, eq(users.id, memberships.userId))
        .innerJoin(roles, eq(roles.id, memberships.roleId))
        .orderBy(asc(users.name)),
    );
    return rows
      .filter((row) => isRole(row.role))
      .map((row) => ({ ...row, role: row.role as Role }));
  }

  /** Quem pode aprovar uma ação com aquele piso de papel. */
  async approvers(tenantId: string, minRole: Role): Promise<Recipient[]> {
    const members = await this.members(tenantId);
    return members.filter((member) => roleSatisfies(member.role, minRole));
  }

  /**
   * Destinatários de uma notificação da automação.
   *
   * Regra: quem CRIOU a automação — é a pessoa que quis ser avisada. Sem
   * criador (usuário removido), cai nos gestores: alguém precisa ver o alerta,
   * e mandar para o tenant inteiro transformaria automação em spam.
   */
  async forAutomation(
    tenantId: string,
    createdBy: string | null,
  ): Promise<Recipient[]> {
    const members = await this.members(tenantId);
    if (createdBy) {
      const owner = members.find((member) => member.userId === createdBy);
      if (owner) {
        return [owner];
      }
    }
    return members.filter((member) => roleSatisfies(member.role, Role.MANAGER));
  }
}
