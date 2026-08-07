import { Injectable, NotFoundException } from '@nestjs/common';
import { and, desc, eq, isNull, type SQL } from 'drizzle-orm';
import { automationActions } from '../db/schema';
import { TenantDbService } from '../db/tenant-db.service';
import type { HitlLevel } from './runtime/action-policy';

export type AutomationActionRow = typeof automationActions.$inferSelect;
export type AutomationActionStatus = AutomationActionRow['status'];

export interface RecordActionInput {
  automationId: string;
  runId: string;
  actionType: string;
  risk: string;
  hitlLevel: HitlLevel;
  minApproverRole: string;
  status: AutomationActionStatus;
  payload: Record<string, unknown>;
  actorUserId?: string | null;
}

// Trilha de auditoria + fila de aprovação das ações (F3-T6).
//
// `tenantId` EXPLÍCITO em todo método (padrão F2-T1/F3-T5): roda no worker
// (tenant do envelope) e no request (tenant do contexto).
//
// 🔒 Nenhum método APAGA linha: uma ação só transita de status. É o que faz
// desta tabela uma auditoria, e não um espelho do estado atual.
@Injectable()
export class AutomationActionsService {
  constructor(private readonly tenantDb: TenantDbService) {}

  /**
   * Registra a ação pedida por uma execução — ou devolve a que já existe.
   *
   * A UNIQUE (tenant, run) é o que impede o redelivery do evento de notificar
   * (ou criar tarefa) duas vezes: `created:false` diz a quem chama que aquele
   * pedido já foi processado e não deve produzir efeito de novo.
   */
  async record(
    tenantId: string,
    input: RecordActionInput,
  ): Promise<{ action: AutomationActionRow; created: boolean }> {
    const inserted = await this.tenantDb.withTenant(tenantId, (tx) =>
      tx
        .insert(automationActions)
        .values({
          tenantId,
          automationId: input.automationId,
          runId: input.runId,
          actionType: input.actionType,
          risk: input.risk,
          hitlLevel: input.hitlLevel,
          minApproverRole: input.minApproverRole,
          status: input.status,
          payload: input.payload,
          actorUserId: input.actorUserId ?? null,
        })
        .onConflictDoNothing({
          target: [automationActions.tenantId, automationActions.runId],
        })
        .returning(),
    );
    if (inserted.length > 0) {
      return { action: inserted[0], created: true };
    }
    const [existing] = await this.tenantDb.withTenant(tenantId, (tx) =>
      tx
        .select()
        .from(automationActions)
        .where(eq(automationActions.runId, input.runId)),
    );
    return { action: existing, created: false };
  }

  // Sem WHERE de tenant DE PROPÓSITO: quem filtra é a policy RLS — é o que faz
  // o teste de isolamento medir a política, não o WHERE da aplicação.
  async list(
    tenantId: string,
    filter: { status?: AutomationActionStatus; automationId?: string } = {},
    limit = 50,
  ): Promise<AutomationActionRow[]> {
    const conditions = [
      filter.status ? eq(automationActions.status, filter.status) : undefined,
      filter.automationId
        ? eq(automationActions.automationId, filter.automationId)
        : undefined,
    ].filter((c): c is NonNullable<typeof c> => c !== undefined);

    return this.tenantDb.withTenant(tenantId, (tx) =>
      tx
        .select()
        .from(automationActions)
        .where(conditions.length > 0 ? and(...conditions) : undefined)
        .orderBy(desc(automationActions.requestedAt))
        .limit(Math.min(Math.max(limit, 1), 200)),
    );
  }

  async findOne(tenantId: string, id: string): Promise<AutomationActionRow> {
    const [row] = await this.tenantDb.withTenant(tenantId, (tx) =>
      tx.select().from(automationActions).where(eq(automationActions.id, id)),
    );
    if (!row) {
      throw new NotFoundException('Acao nao encontrada');
    }
    return row;
  }

  /** Desfecho de uma execução (autônoma ou aprovada). */
  async markExecuted(
    tenantId: string,
    id: string,
    result: Record<string, unknown>,
    actorUserId: string | null,
  ): Promise<AutomationActionRow> {
    return this.patch(tenantId, id, {
      status: 'executed',
      result,
      actorUserId,
      error: null,
      executedAt: new Date(),
    });
  }

  /**
   * Tipo de ação que o executor não realiza. Estado PRÓPRIO, não `failed`:
   * nada quebrou — a automação pediu algo que o produto ainda não faz, e a
   * auditoria precisa distinguir isso de uma entrega que deu errado.
   */
  async markUnsupported(
    tenantId: string,
    id: string,
    reason: string,
  ): Promise<AutomationActionRow> {
    return this.patch(tenantId, id, { status: 'unsupported', error: reason });
  }

  /** `error` já chega sanitizado (nunca corpo cru de terceiro). */
  async markFailed(
    tenantId: string,
    id: string,
    error: string,
    actorUserId: string | null = null,
  ): Promise<AutomationActionRow> {
    return this.patch(tenantId, id, {
      status: 'failed',
      error,
      actorUserId,
      executedAt: new Date(),
    });
  }

  /**
   * 🔒 Reserva a ação para UMA decisão humana, e registra quem decidiu.
   *
   * Checar "está pendente" e gravar a decisão precisa ser o MESMO comando: com
   * leitura antes e escrita depois, dois cliques simultâneos (ou dois
   * aprovadores) passam os dois pela checagem e o efeito colateral acontece
   * duas vezes — a UNIQUE (tenant, run) só cobre o redelivery do evento, não o
   * clique. O `decided_by IS NULL` no WHERE é o que serializa: quem não voltar
   * com linha perdeu a corrida e nunca chega a executar.
   */
  async claimForApproval(
    tenantId: string,
    id: string,
    decidedBy: string,
  ): Promise<AutomationActionRow | null> {
    return this.claim(tenantId, id, isNull(automationActions.decidedBy), {
      decidedBy,
      decidedAt: new Date(),
    });
  }

  /** Mesma corrida da aprovação, do outro lado: rejeitar também decide uma vez só. */
  async claimRejection(
    tenantId: string,
    id: string,
    decidedBy: string,
    reason: string | null,
  ): Promise<AutomationActionRow | null> {
    return this.claim(tenantId, id, isNull(automationActions.decidedBy), {
      status: 'rejected',
      decidedBy,
      decidedAt: new Date(),
      error: reason,
    });
  }

  /**
   * 🔒 Reserva a ação para UMA execução (single-flight do lado do worker).
   *
   * Marcar `executed_at` na reserva — antes do handler — é o que impede duas
   * entregas quando a mesma ação chega por dois caminhos (redelivery em
   * paralelo, ou retomada de uma execução autônoma interrompida).
   */
  async claimExecution(
    tenantId: string,
    id: string,
  ): Promise<AutomationActionRow | null> {
    return this.claim(tenantId, id, isNull(automationActions.executedAt), {
      executedAt: new Date(),
    });
  }

  // Todo claim exige `status = 'pending'`: os estados finais (executed,
  // rejected, failed, unsupported) e as sugestões nunca são reabertos.
  private async claim(
    tenantId: string,
    id: string,
    guard: SQL | undefined,
    patch: Partial<typeof automationActions.$inferInsert>,
  ): Promise<AutomationActionRow | null> {
    const [row] = await this.tenantDb.withTenant(tenantId, (tx) =>
      tx
        .update(automationActions)
        .set({ ...patch, updatedAt: new Date() })
        .where(
          and(
            eq(automationActions.id, id),
            eq(automationActions.status, 'pending'),
            guard,
          ),
        )
        .returning(),
    );
    return row ?? null;
  }

  private async patch(
    tenantId: string,
    id: string,
    patch: Partial<typeof automationActions.$inferInsert>,
  ): Promise<AutomationActionRow> {
    const [row] = await this.tenantDb.withTenant(tenantId, (tx) =>
      tx
        .update(automationActions)
        .set({ ...patch, updatedAt: new Date() })
        .where(eq(automationActions.id, id))
        .returning(),
    );
    if (!row) {
      throw new NotFoundException('Acao nao encontrada');
    }
    return row;
  }
}
