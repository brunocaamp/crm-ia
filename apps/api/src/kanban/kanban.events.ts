// Topicos de evento do modulo Kanban (F3-T1). Toda mudanca de estado publica um
// evento no event bus para realtime (WebSocket futuro) e para automacoes
// reagirem (Kanban + automacoes sao o modulo em escopo). Convencao de 3 partes
// `modulo.entidade.acao`, como `datasource.connection.broken`. topic -> stream
// `events:{topic}` (ver apps/api/src/bus).

export const BOARD_CREATED_TOPIC = 'kanban.board.created';
export const BOARD_UPDATED_TOPIC = 'kanban.board.updated';
export const BOARD_DELETED_TOPIC = 'kanban.board.deleted';

export const COLUMN_CREATED_TOPIC = 'kanban.column.created';
export const COLUMN_UPDATED_TOPIC = 'kanban.column.updated';
export const COLUMN_DELETED_TOPIC = 'kanban.column.deleted';

export const CARD_CREATED_TOPIC = 'kanban.card.created';
export const CARD_UPDATED_TOPIC = 'kanban.card.updated';
export const CARD_MOVED_TOPIC = 'kanban.card.moved';
export const CARD_DELETED_TOPIC = 'kanban.card.deleted';

// Payloads carregam so identificadores + o que mudou (nunca o objeto inteiro):
// o consumidor que precisar do estado completo le do Postgres. tenant_id viaja
// no envelope (OutboundContextService), nunca no payload.
export interface BoardEventPayload {
  boardId: string;
}

export interface ColumnEventPayload {
  boardId: string;
  columnId: string;
}

export interface CardEventPayload {
  boardId: string;
  columnId: string;
  cardId: string;
}

// `moved` carrega a transicao completa (coluna origem -> destino + posicao) —
// e o que uma automacao do tipo "card entrou em Concluido" precisa para reagir
// sem re-consultar o estado anterior.
export interface CardMovedEventPayload {
  boardId: string;
  cardId: string;
  fromColumnId: string;
  toColumnId: string;
  position: number;
}
