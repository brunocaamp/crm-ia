import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { EventEnvelope } from '@crm-ia/shared';
import { TenantContextService } from './tenant-context.service';

export type { EventEnvelope };

// Contexto que acompanha toda chamada ao servico de IA (regra do CLAUDE.md:
// tenant_id no escopo de toda chamada externa).
export interface AiRequestContext {
  tenantId: string;
  userId: string;
}

// Ponto unico onde o tenant_id da request e carimbado em tudo que sai da API
// (eventos, chamadas ao servico de IA). Le do TenantContextService e recusa
// (via getTenantId) se nao houver contexto — nada sai sem tenant.
@Injectable()
export class OutboundContextService {
  constructor(private readonly tenantContext: TenantContextService) {}

  buildEventEnvelope<T>(type: string, payload: T): EventEnvelope<T> {
    return {
      eventId: randomUUID(),
      type,
      tenantId: this.tenantContext.getTenantId(),
      occurredAt: new Date().toISOString(),
      payload,
    };
  }

  buildAiRequestContext(): AiRequestContext {
    const principal = this.tenantContext.getPrincipal();
    if (!principal) {
      throw new Error('Sem contexto de tenant para chamada ao servico de IA');
    }
    return { tenantId: principal.tenantId, userId: principal.userId };
  }
}
