import { Injectable, NotFoundException } from '@nestjs/common';
import { and, desc, eq, sql } from 'drizzle-orm';
import { etlJobs } from '../db/schema';
import type { MetricGranularity } from '../db/schema/metrics';
import { TenantDbService } from '../db/tenant-db.service';

export type EtlJobRow = typeof etlJobs.$inferSelect;

export interface EnqueueJobInput {
  source: string;
  accountId: string;
  windowStart: Date;
  windowEnd: Date;
  granularity: MetricGranularity;
  scheduledAt?: Date;
}

// Camada de dados dos jobs de ETL (F2-T2). Mesmo contrato da F2-T1: TODO metodo
// recebe o `tenantId` EXPLICITO — este servico roda no request (controller
// passa o tenant do contexto) e no worker (tenant vem do envelope do evento),
// entao nunca le contexto ambiente. `withTenant` + RLS sao as duas camadas.
@Injectable()
export class EtlJobsService {
  constructor(private readonly tenantDb: TenantDbService) {}

  // Enfileira uma janela. IDEMPOTENTE POR JANELA: a UNIQUE
  // (tenant, source, account, granularity, window) faz o reenfileiramento
  // REUSAR a linha em vez de criar um job irmao — pedir a mesma janela duas
  // vezes reprocessa, nunca duplica o trabalho em paralelo.
  //
  // O reset de `attempts` faz o corte de poison message valer POR
  // ENFILEIRAMENTO (o redelivery do bus e que fica limitado), nao para sempre:
  // uma fonte cronicamente quebrada gasta ETL_MAX_JOB_ATTEMPTS por tick do
  // scheduler. Alerta de falha cronica (contador de falhas consecutivas) e
  // follow-up — hoje o sinal e `status=failed` + `last_error` no GET /etl/jobs.
  async enqueue(tenantId: string, input: EnqueueJobInput): Promise<EtlJobRow> {
    const [job] = await this.tenantDb.withTenant(tenantId, (tx) =>
      tx
        .insert(etlJobs)
        .values({
          tenantId,
          source: input.source,
          accountId: input.accountId,
          windowStart: input.windowStart,
          windowEnd: input.windowEnd,
          granularity: input.granularity,
          status: 'pending',
          scheduledAt: input.scheduledAt ?? new Date(),
        })
        .onConflictDoUpdate({
          target: [
            etlJobs.tenantId,
            etlJobs.source,
            etlJobs.accountId,
            etlJobs.granularity,
            etlJobs.windowStart,
            etlJobs.windowEnd,
          ],
          set: {
            status: 'pending',
            attempts: 0,
            lastError: null,
            scheduledAt: input.scheduledAt ?? new Date(),
            updatedAt: new Date(),
          },
        })
        .returning(),
    );
    return job;
  }

  // Sem WHERE de tenant DE PROPOSITO: quem filtra e a policy RLS (o
  // `withTenant` seta o contexto). E isto que faz o teste de isolamento medir a
  // policy de verdade — nao "conserte" adicionando um WHERE, ou o assert
  // negativo passa a valer nada. Mesmo padrao de DataSourceConnectionsService.
  async list(tenantId: string, limit = 50): Promise<EtlJobRow[]> {
    return this.tenantDb.withTenant(tenantId, (tx) =>
      tx
        .select()
        .from(etlJobs)
        .orderBy(desc(etlJobs.createdAt))
        .limit(Math.min(Math.max(limit, 1), 200)),
    );
  }

  async findOne(tenantId: string, id: string): Promise<EtlJobRow> {
    const [job] = await this.tenantDb.withTenant(tenantId, (tx) =>
      tx
        .select()
        .from(etlJobs)
        .where(and(eq(etlJobs.id, id), eq(etlJobs.tenantId, tenantId))),
    );
    if (!job) {
      throw new NotFoundException('Job de ETL nao encontrado');
    }
    return job;
  }

  // Marca `running` e incrementa a tentativa. Devolve null se o job sumiu
  // (removido entre publicar o evento e o worker pegar).
  async markRunning(tenantId: string, id: string): Promise<EtlJobRow | null> {
    const [job] = await this.tenantDb.withTenant(tenantId, (tx) =>
      tx
        .update(etlJobs)
        .set({
          status: 'running',
          attempts: sql`${etlJobs.attempts} + 1`,
          startedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(and(eq(etlJobs.id, id), eq(etlJobs.tenantId, tenantId)))
        .returning(),
    );
    return job ?? null;
  }

  async markSucceeded(
    tenantId: string,
    id: string,
    pointsIngested: number,
  ): Promise<void> {
    await this.tenantDb.withTenant(tenantId, (tx) =>
      tx
        .update(etlJobs)
        .set({
          status: 'succeeded',
          pointsIngested,
          lastError: null,
          finishedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(and(eq(etlJobs.id, id), eq(etlJobs.tenantId, tenantId))),
    );
  }

  // `reason` ja chega sanitizado (nunca corpo cru de provedor).
  async markFailed(
    tenantId: string,
    id: string,
    reason: string,
  ): Promise<void> {
    await this.tenantDb.withTenant(tenantId, (tx) =>
      tx
        .update(etlJobs)
        .set({
          status: 'failed',
          lastError: reason,
          finishedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(and(eq(etlJobs.id, id), eq(etlJobs.tenantId, tenantId))),
    );
  }
}
