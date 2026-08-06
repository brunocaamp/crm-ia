import { Injectable } from '@nestjs/common';
import { and, eq, sql } from 'drizzle-orm';
import { automations } from '../db/schema';
import { TenantDbService } from '../db/tenant-db.service';

export type AutomationRow = typeof automations.$inferSelect;

// Leitura de automações do lado do WORKER (F3-T5).
//
// Existe separado do `AutomationsService` por causa do contrato de tenant: o
// serviço de negócio lê o tenant do `TenantContextService` (request), e o
// worker não tem request nenhum — o tenant vem do envelope do evento. Todo
// método aqui recebe `tenantId` EXPLÍCITO (padrão F2-T1/F2-T2). Misturar os
// dois no mesmo serviço abriria a porta para alguém, um dia, ler contexto
// ambiente num caminho que não tem contexto.
@Injectable()
export class AutomationLookupService {
  constructor(private readonly tenantDb: TenantDbService) {}

  async findActive(
    tenantId: string,
    automationId: string,
  ): Promise<AutomationRow | null> {
    const [row] = await this.tenantDb.withTenant(tenantId, (tx) =>
      tx
        .select()
        .from(automations)
        .where(
          and(
            eq(automations.id, automationId),
            eq(automations.status, 'active'),
          ),
        ),
    );
    return row ?? null;
  }

  async find(
    tenantId: string,
    automationId: string,
  ): Promise<AutomationRow | null> {
    const [row] = await this.tenantDb.withTenant(tenantId, (tx) =>
      tx.select().from(automations).where(eq(automations.id, automationId)),
    );
    return row ?? null;
  }

  /**
   * Automações ATIVAS do tenant cujo gatilho é aquele tipo de evento.
   *
   * O `eventType` não é concatenado no SQL: entra como bind param sobre o jsonb
   * (`spec->'trigger'->>'eventType'`), mesmo cuidado do `dimensions ->> $n` da
   * camada semântica. E a lista de tipos válidos já é uma allowlist fechada na
   * spec (F3-T3).
   */
  async activeByEventType(
    tenantId: string,
    eventType: string,
  ): Promise<AutomationRow[]> {
    return this.tenantDb.withTenant(tenantId, (tx) =>
      tx
        .select()
        .from(automations)
        .where(
          and(
            eq(automations.status, 'active'),
            sql`${automations.spec} -> 'trigger' ->> 'type' = 'event'`,
            sql`${automations.spec} -> 'trigger' ->> 'eventType' = ${eventType}`,
          ),
        ),
    );
  }
}
