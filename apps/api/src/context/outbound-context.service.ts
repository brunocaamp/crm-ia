import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { TenantContextService } from './tenant-context.service';

// Envelope de evento de fila. tenant_id e OBRIGATORIO (regra do CLAUDE.md: o
// tenant_id viaja no envelope de todo evento). Quando o barramento (Redis
// Streams) e o cliente do servico de IA forem implementados, este contrato
// migra para packages/shared para ser compartilhado com services/ai.
export interface EventEnvelope<T> {
  id: string;
  type: string;
  tenantId: string;
  occurredAt: string;
  payload: T;
}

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
      id: randomUUID(),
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
