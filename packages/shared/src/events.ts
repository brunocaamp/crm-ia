// Envelope padrao de evento de fila (Redis Streams por enquanto — ver
// apps/api/src/bus). tenant_id (tenantId) e SEMPRE obrigatorio: regra de
// arquitetura do CLAUDE.md, nao um campo opcional.
export interface EventEnvelope<T = unknown> {
  eventId: string;
  tenantId: string;
  type: string;
  payload: T;
  occurredAt: string;
}
