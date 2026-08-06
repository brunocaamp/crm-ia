import { BadRequestException, Injectable } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { automationActionPolicies } from '../db/schema';
import { TenantDbService } from '../db/tenant-db.service';
import {
  ACTION_RISK,
  resolveActionPolicy,
  validateActionPolicy,
  type ResolvedActionPolicy,
} from './runtime/action-policy';
import type { AutomationActionType } from './spec/automation-spec';

export type ActionPolicyRow = typeof automationActionPolicies.$inferSelect;

// Configuração de HITL por tipo de ação (F3-T6). `tenantId` explícito (roda no
// worker e no request).
//
// 🔒 O clamp de `runtime/action-policy.ts` é aplicado nos DOIS lados: a escrita
// recusa com 400 o que viola o teto de risco, e a leitura rebaixa de novo. Se
// alguém escrever direto no banco, a leitura ainda protege — a tabela nunca é
// a última palavra sobre autonomia.
@Injectable()
export class ActionPolicyService {
  constructor(private readonly tenantDb: TenantDbService) {}

  async resolve(
    tenantId: string,
    actionType: AutomationActionType,
  ): Promise<ResolvedActionPolicy> {
    const [row] = await this.tenantDb.withTenant(tenantId, (tx) =>
      tx
        .select()
        .from(automationActionPolicies)
        .where(eq(automationActionPolicies.actionType, actionType)),
    );
    return resolveActionPolicy(actionType, row ?? null);
  }

  /** Todas as políticas efetivas — inclusive as que caem no default. */
  async listEffective(tenantId: string): Promise<ResolvedActionPolicy[]> {
    const rows = await this.tenantDb.withTenant(tenantId, (tx) =>
      tx.select().from(automationActionPolicies),
    );
    const byType = new Map(rows.map((row) => [row.actionType, row]));
    return (Object.keys(ACTION_RISK) as AutomationActionType[]).map((type) =>
      resolveActionPolicy(type, byType.get(type) ?? null),
    );
  }

  async set(
    tenantId: string,
    actionType: AutomationActionType,
    input: { level: string; minApproverRole?: string },
    updatedBy: string | null,
  ): Promise<ResolvedActionPolicy> {
    if (!(actionType in ACTION_RISK)) {
      throw new BadRequestException(`tipo de acao desconhecido: ${actionType}`);
    }
    const errors = validateActionPolicy(actionType, input);
    if (errors.length > 0) {
      throw new BadRequestException({
        message: 'politica de acao invalida',
        errors,
      });
    }
    // Grava o que foi pedido já normalizado pelo resolvedor: assim a linha nunca
    // guarda um valor que a leitura teria de rebaixar.
    const resolved = resolveActionPolicy(actionType, {
      level: input.level,
      minApproverRole:
        input.minApproverRole ??
        resolveActionPolicy(actionType, null).minApproverRole,
    });

    await this.tenantDb.withTenant(tenantId, (tx) =>
      tx
        .insert(automationActionPolicies)
        .values({
          tenantId,
          actionType,
          level: resolved.level,
          minApproverRole: resolved.minApproverRole,
          updatedBy,
        })
        .onConflictDoUpdate({
          target: [
            automationActionPolicies.tenantId,
            automationActionPolicies.actionType,
          ],
          set: {
            level: resolved.level,
            minApproverRole: resolved.minApproverRole,
            updatedBy,
            updatedAt: new Date(),
          },
        }),
    );
    return resolved;
  }

  async clear(tenantId: string, actionType: string): Promise<void> {
    await this.tenantDb.withTenant(tenantId, (tx) =>
      tx
        .delete(automationActionPolicies)
        .where(
          and(
            eq(automationActionPolicies.tenantId, tenantId),
            eq(automationActionPolicies.actionType, actionType),
          ),
        ),
    );
  }
}
