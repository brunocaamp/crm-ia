import { Injectable, NotFoundException } from '@nestjs/common';
import { and, desc, eq, sql } from 'drizzle-orm';
import { automationRuns } from '../db/schema';
import { TenantDbService } from '../db/tenant-db.service';
import type { AutomationSpec } from './spec/automation-spec';

export type AutomationRunRow = typeof automationRuns.$inferSelect;
export type AutomationTriggerKind = 'cron' | 'event' | 'manual';

// Estágios de UMA execução. O checkpoint guarda o último estágio CONCLUÍDO —
// é o que permite retomar em vez de reiniciar quando a mensagem é redelivrada
// depois de o processo cair.
export type RunStage = 'evaluated' | 'acted';

export interface RunCheckpoint {
  stage: RunStage;
  observedValue: number | null;
  conditionMet: boolean | null;
  window: { from: string; to: string };
  components?: Record<string, number | null>;
  sources?: string[];
  warnings?: string[];
}

export interface EnqueueRunInput {
  automationId: string;
  automationVersion: number;
  spec: AutomationSpec;
  triggerKind: AutomationTriggerKind;
  dedupeKey: string;
  scheduledAt: Date;
}

// Camada de dados do ledger de execuções (F3-T5).
//
// Todo método recebe `tenantId` EXPLÍCITO — mesmo contrato da F2-T1/F2-T2:
// este serviço roda no request (controller passa o tenant do contexto) e no
// worker (tenant vem do envelope do evento), então nunca lê contexto ambiente.
// `withTenant` + RLS são as duas camadas.
@Injectable()
export class AutomationRunsService {
  constructor(private readonly tenantDb: TenantDbService) {}

  /**
   * Cria o run — ou devolve o que já existe para aquele disparo.
   *
   * 🔴 Diferente do `EtlJobsService.enqueue`, o conflito NÃO reseta a linha: lá
   * reprocessar a mesma janela é desejável (a ingestão é idempotente), aqui
   * re-executar o mesmo horário nominal notificaria o usuário duas vezes. Quem
   * chama olha `created` e só publica o evento de trabalho quando é novo.
   */
  async enqueue(
    tenantId: string,
    input: EnqueueRunInput,
  ): Promise<{ run: AutomationRunRow; created: boolean }> {
    const inserted = await this.tenantDb.withTenant(tenantId, (tx) =>
      tx
        .insert(automationRuns)
        .values({
          tenantId,
          automationId: input.automationId,
          automationVersion: input.automationVersion,
          spec: input.spec,
          triggerKind: input.triggerKind,
          dedupeKey: input.dedupeKey,
          status: 'pending',
          scheduledAt: input.scheduledAt,
        })
        .onConflictDoNothing({
          target: [
            automationRuns.tenantId,
            automationRuns.automationId,
            automationRuns.dedupeKey,
          ],
        })
        .returning(),
    );
    if (inserted.length > 0) {
      return { run: inserted[0], created: true };
    }

    const [existing] = await this.tenantDb.withTenant(tenantId, (tx) =>
      tx
        .select()
        .from(automationRuns)
        .where(
          and(
            eq(automationRuns.automationId, input.automationId),
            eq(automationRuns.dedupeKey, input.dedupeKey),
          ),
        ),
    );
    return { run: existing, created: false };
  }

  // Sem WHERE de tenant DE PROPÓSITO nas leituras de lista: quem filtra é a
  // policy RLS (o `withTenant` seta o contexto). É isto que faz o teste de
  // isolamento medir a política — não "conserte" adicionando um WHERE.
  async list(
    tenantId: string,
    automationId?: string,
    limit = 50,
  ): Promise<AutomationRunRow[]> {
    return this.tenantDb.withTenant(tenantId, (tx) => {
      const query = tx.select().from(automationRuns);
      return (
        automationId
          ? query.where(eq(automationRuns.automationId, automationId))
          : query
      )
        .orderBy(desc(automationRuns.createdAt))
        .limit(Math.min(Math.max(limit, 1), 200));
    });
  }

  async findOne(tenantId: string, id: string): Promise<AutomationRunRow> {
    const [row] = await this.tenantDb.withTenant(tenantId, (tx) =>
      tx.select().from(automationRuns).where(eq(automationRuns.id, id)),
    );
    if (!row) {
      throw new NotFoundException('Execucao nao encontrada');
    }
    return row;
  }

  /** Marca `running` e incrementa a tentativa. `null` = o run sumiu. */
  async markRunning(
    tenantId: string,
    id: string,
  ): Promise<AutomationRunRow | null> {
    const [row] = await this.tenantDb.withTenant(tenantId, (tx) =>
      tx
        .update(automationRuns)
        .set({
          status: 'running',
          attempts: sql`${automationRuns.attempts} + 1`,
          startedAt: sql`coalesce(${automationRuns.startedAt}, now())`,
          heartbeatAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(automationRuns.id, id))
        .returning(),
    );
    return row ?? null;
  }

  /** Sinal de vida de execução longa (observabilidade; nada depende dele). */
  async heartbeat(tenantId: string, id: string): Promise<void> {
    await this.tenantDb.withTenant(tenantId, (tx) =>
      tx
        .update(automationRuns)
        .set({ heartbeatAt: new Date(), updatedAt: new Date() })
        .where(eq(automationRuns.id, id)),
    );
  }

  /**
   * Grava o estágio concluído. É o que faz o redelivery RETOMAR: um run que já
   * avaliou a métrica não paga a leitura de novo (nem cota, nem tempo).
   */
  async saveCheckpoint(
    tenantId: string,
    id: string,
    checkpoint: RunCheckpoint,
  ): Promise<void> {
    await this.tenantDb.withTenant(tenantId, (tx) =>
      tx
        .update(automationRuns)
        .set({
          checkpoint,
          observedValue: checkpoint.observedValue,
          conditionMet: checkpoint.conditionMet,
          heartbeatAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(automationRuns.id, id)),
    );
  }

  async markSucceeded(
    tenantId: string,
    id: string,
    result: {
      conditionMet: boolean;
      observedValue: number | null;
      costUsd: number;
    },
  ): Promise<void> {
    await this.finish(tenantId, id, {
      status: 'succeeded',
      conditionMet: result.conditionMet,
      observedValue: result.observedValue,
      costUsd: result.costUsd,
      lastError: null,
      skipReason: null,
    });
  }

  /** `skipped` não é falha: é a automação decidindo não agir, com motivo. */
  async markSkipped(
    tenantId: string,
    id: string,
    reason: string,
    result: {
      conditionMet?: boolean | null;
      observedValue?: number | null;
      costUsd?: number;
    } = {},
  ): Promise<void> {
    await this.finish(tenantId, id, {
      status: 'skipped',
      skipReason: reason,
      conditionMet: result.conditionMet ?? null,
      observedValue: result.observedValue ?? null,
      costUsd: result.costUsd ?? 0,
      lastError: null,
    });
  }

  /** `reason` já chega sanitizado (nunca corpo cru de terceiro). */
  async markFailed(
    tenantId: string,
    id: string,
    reason: string,
    costUsd = 0,
  ): Promise<void> {
    await this.finish(tenantId, id, {
      status: 'failed',
      lastError: reason,
      costUsd,
    });
  }

  private async finish(
    tenantId: string,
    id: string,
    patch: Partial<typeof automationRuns.$inferInsert>,
  ): Promise<void> {
    await this.tenantDb.withTenant(tenantId, (tx) =>
      tx
        .update(automationRuns)
        .set({ ...patch, finishedAt: new Date(), updatedAt: new Date() })
        .where(eq(automationRuns.id, id)),
    );
  }
}
