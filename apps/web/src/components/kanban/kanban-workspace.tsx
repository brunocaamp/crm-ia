'use client';

import { Plus } from 'lucide-react';
import * as React from 'react';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import {
  createBoardAction,
  createCardAction,
  createColumnAction,
  deleteCardAction,
  getBoardAction,
  moveCardAction,
  updateCardAction,
  type CardInput,
} from '@/lib/kanban-actions';
import { locateCard, moveCardInBoard } from '@/lib/kanban-board-ops';
import {
  DEFAULT_FILTERS,
  extractLabels,
  type CardFilters,
} from '@/lib/kanban-filter';
import type {
  BoardDetail,
  BoardSummary,
  KanbanRealtimeEvent,
  Member,
} from '@/lib/kanban-types';
import { BoardListView } from './board-list-view';
import { CardEditor } from './card-editor';
import { KanbanBoard } from './kanban-board';
import { KanbanFilters } from './kanban-filters';
import type { MoveCommand } from './kanban-card';

interface KanbanWorkspaceProps {
  boards: BoardSummary[];
  members: Member[];
  initialBoard: BoardDetail | null;
  canManageStructure: boolean;
}

type View = 'kanban' | 'list';

// Orquestrador do modulo Kanban (F3-T2). Client component: mantem o board
// carregado, os filtros, o modo (Kanban/Lista) e o estado de "card pego" para
// mover por teclado. Todo acesso a dado passa por Server Action; o realtime
// (server->cliente) chega por SSE em /kanban/stream (o token nunca vai ao
// browser). O servidor e a fonte de verdade: o estado otimista de mover e
// reconciliado por um refetch.
export function KanbanWorkspace({
  boards: initialBoards,
  members,
  initialBoard,
  canManageStructure,
}: KanbanWorkspaceProps) {
  const [boards, setBoards] = React.useState(initialBoards);
  const [selectedBoardId, setSelectedBoardId] = React.useState<string | null>(
    initialBoard?.id ?? initialBoards[0]?.id ?? null,
  );
  const [board, setBoard] = React.useState<BoardDetail | null>(initialBoard);
  const [view, setView] = React.useState<View>('kanban');
  const [filters, setFilters] = React.useState<CardFilters>(DEFAULT_FILTERS);
  const [grabbedCardId, setGrabbedCardId] = React.useState<string | null>(null);
  const [grabSnapshot, setGrabSnapshot] = React.useState<BoardDetail | null>(null);
  const [editingCardId, setEditingCardId] = React.useState<string | null>(null);
  const [loadingBoard, setLoadingBoard] = React.useState(false);
  const [announcement, setAnnouncement] = React.useState('');
  const [newBoardName, setNewBoardName] = React.useState('');
  const [addingBoard, setAddingBoard] = React.useState(false);

  const [now] = React.useState(() => Date.now());
  const boardRef = React.useRef<HTMLDivElement>(null);
  const draggingRef = React.useRef<string | null>(null);
  const grabbedRef = React.useRef<string | null>(null);
  const selectedRef = React.useRef(selectedBoardId);
  const refreshTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const fetchToken = React.useRef(0);

  React.useEffect(() => {
    grabbedRef.current = grabbedCardId;
  }, [grabbedCardId]);
  React.useEffect(() => {
    selectedRef.current = selectedBoardId;
  }, [selectedBoardId]);

  const memberById = React.useMemo(
    () => new Map(members.map((m) => [m.userId, m])),
    [members],
  );
  const assigneeName = React.useCallback(
    (id: string | null) => (id ? (memberById.get(id)?.name ?? null) : null),
    [memberById],
  );

  const labels = React.useMemo(
    () => (board ? extractLabels(board.columns.flatMap((c) => c.cards)) : []),
    [board],
  );

  const announce = React.useCallback((text: string) => setAnnouncement(text), []);

  const focusGrip = React.useCallback((cardId: string) => {
    requestAnimationFrame(() => {
      boardRef.current
        ?.querySelector<HTMLButtonElement>(`[data-grip="${cardId}"]`)
        ?.focus();
    });
  }, []);

  const refresh = React.useCallback(async (boardId: string) => {
    const token = ++fetchToken.current;
    const fresh = await getBoardAction(boardId);
    // Descarta resposta obsoleta (troca de board no meio) ou de outro board.
    if (token === fetchToken.current && fresh && fresh.id === selectedRef.current) {
      setBoard(fresh);
    }
  }, []);

  // Debounced: um refetch por rajada de eventos. Nunca refetch com um card pego
  // (moveria o card sob o usuario) — o drop/cancel reconcilia depois.
  const scheduleRefresh = React.useCallback(() => {
    if (grabbedRef.current) return;
    const boardId = selectedRef.current;
    if (!boardId) return;
    if (refreshTimer.current) clearTimeout(refreshTimer.current);
    refreshTimer.current = setTimeout(() => void refresh(boardId), 150);
  }, [refresh]);

  // Troca de board: busca o detalhe (o board inicial ja vem do servidor). Toda
  // atualizacao de estado acontece dentro da funcao assincrona (nunca sincrona no
  // corpo do efeito) para nao disparar renders em cascata.
  const loadedBoardId = React.useRef(initialBoard?.id ?? null);
  React.useEffect(() => {
    let active = true;
    void (async () => {
      if (!selectedBoardId) {
        if (active) setBoard(null);
        return;
      }
      if (loadedBoardId.current === selectedBoardId) return;
      if (active) setLoadingBoard(true);
      await refresh(selectedBoardId);
      loadedBoardId.current = selectedBoardId;
      if (active) setLoadingBoard(false);
    })();
    return () => {
      active = false;
    };
  }, [selectedBoardId, refresh]);

  // Assinatura SSE de realtime. EventSource same-origin -> Route Handler do Next
  // le o cookie e faz o proxy. Em evento do board atual, refetch (debounce). No
  // `open` (inclui reconexao automatica), refetch para cobrir eventos perdidos.
  React.useEffect(() => {
    const ES =
      typeof window !== 'undefined'
        ? (window as unknown as { EventSource?: typeof EventSource }).EventSource
        : undefined;
    if (!ES) return;
    const source = new ES('/kanban/stream');
    source.onopen = () => scheduleRefresh();
    source.onmessage = (event: MessageEvent) => {
      try {
        const parsed = JSON.parse(event.data as string) as KanbanRealtimeEvent;
        if (parsed.payload?.boardId === selectedRef.current) {
          scheduleRefresh();
        }
      } catch {
        // heartbeat/keepalive ou bloco parcial — ignora.
      }
    };
    return () => source.close();
  }, [scheduleRefresh]);

  // Persiste um move (otimista ja aplicado) e reconcilia com a fonte de verdade.
  const persistMove = React.useCallback(
    async (cardId: string, toColumnId: string, position: number) => {
      if (!selectedRef.current) return;
      const res = await moveCardAction(selectedRef.current, cardId, {
        columnId: toColumnId,
        position,
      });
      if (!res) {
        void refresh(selectedRef.current);
      }
    },
    [refresh],
  );

  const cardTitle = React.useCallback(
    (cardId: string): string => {
      if (!board) return '';
      for (const column of board.columns) {
        const found = column.cards.find((c) => c.id === cardId);
        if (found) return found.title;
      }
      return '';
    },
    [board],
  );

  const grab = (cardId: string) => {
    setGrabSnapshot(board);
    setGrabbedCardId(cardId);
    announce(
      `${cardTitle(cardId)} pego. Use as setas para mover, Enter para soltar, Esc para cancelar.`,
    );
    focusGrip(cardId);
  };

  const drop = async (cardId: string) => {
    setGrabbedCardId(null);
    const snapshot = grabSnapshot;
    setGrabSnapshot(null);
    if (!board) return;
    const loc = locateCard(board, cardId);
    if (!loc) return;
    const column = board.columns[loc.columnIndex];
    announce(`${cardTitle(cardId)} solto em ${column.name}, posicao ${loc.cardIndex + 1}.`);
    focusGrip(cardId);
    // Se voltou a origem, nao ha o que persistir.
    const origin = snapshot ? locateCard(snapshot, cardId) : null;
    if (
      origin &&
      snapshot!.columns[origin.columnIndex].id === column.id &&
      origin.cardIndex === loc.cardIndex
    ) {
      return;
    }
    await persistMove(cardId, column.id, loc.cardIndex);
  };

  const cancel = (cardId: string) => {
    if (grabSnapshot) setBoard(grabSnapshot);
    setGrabbedCardId(null);
    setGrabSnapshot(null);
    announce('Movimento cancelado.');
    focusGrip(cardId);
  };

  const onCommand = (cardId: string, command: MoveCommand) => {
    if (command === 'toggle') {
      if (grabbedCardId === cardId) void drop(cardId);
      else grab(cardId);
      return;
    }
    if (command === 'cancel') {
      if (grabbedCardId === cardId) cancel(cardId);
      return;
    }
    // Setas so agem sobre o card pego.
    if (grabbedCardId !== cardId || !board) return;
    const loc = locateCard(board, cardId);
    if (!loc) return;
    const column = board.columns[loc.columnIndex];

    let toColumnIndex = loc.columnIndex;
    let toIndex = loc.cardIndex;
    if (command === 'up') {
      if (loc.cardIndex === 0) return;
      toIndex = loc.cardIndex - 1;
    } else if (command === 'down') {
      if (loc.cardIndex >= column.cards.length - 1) return;
      toIndex = loc.cardIndex + 1;
    } else if (command === 'left') {
      if (loc.columnIndex === 0) return;
      toColumnIndex = loc.columnIndex - 1;
    } else if (command === 'right') {
      if (loc.columnIndex >= board.columns.length - 1) return;
      toColumnIndex = loc.columnIndex + 1;
    }

    const toColumn = board.columns[toColumnIndex];
    const targetIndex =
      command === 'left' || command === 'right'
        ? Math.min(loc.cardIndex, toColumn.cards.length)
        : toIndex;
    const next = moveCardInBoard(board, cardId, toColumn.id, targetIndex);
    setBoard(next);
    const after = locateCard(next, cardId);
    announce(
      `${cardTitle(cardId)} em ${toColumn.name}, posicao ${(after?.cardIndex ?? 0) + 1}.`,
    );
    focusGrip(cardId);
  };

  // Mouse (DnD nativo) e Lista: mover para o fim de uma coluna.
  const moveToColumn = (cardId: string, toColumnId: string) => {
    if (!board) return;
    const toColumn = board.columns.find((c) => c.id === toColumnId);
    if (!toColumn) return;
    const next = moveCardInBoard(board, cardId, toColumnId, toColumn.cards.length);
    setBoard(next);
    const after = locateCard(next, cardId);
    void persistMove(cardId, toColumnId, after?.cardIndex ?? 0);
  };

  const onDropCard = (toColumnId: string) => {
    const cardId = draggingRef.current;
    draggingRef.current = null;
    if (cardId) moveToColumn(cardId, toColumnId);
  };

  const addCard = async (columnId: string, title: string) => {
    if (!board) return;
    const input: CardInput = { columnId, title };
    const created = await createCardAction(board.id, input);
    if (created) void refresh(board.id);
  };

  const saveCard = async (
    cardId: string,
    patch: Partial<Omit<CardInput, 'columnId'>>,
  ) => {
    if (!board) return;
    const updated = await updateCardAction(board.id, cardId, patch);
    setEditingCardId(null);
    if (updated) void refresh(board.id);
  };

  const removeCard = async (cardId: string) => {
    if (!board) return;
    setEditingCardId(null);
    const boardId = board.id;
    const ok = await deleteCardAction(boardId, cardId);
    if (ok) void refresh(boardId);
  };

  const addColumn = async (name: string) => {
    if (!board) return;
    const created = await createColumnAction(board.id, name);
    if (created) void refresh(board.id);
  };

  const addBoard = async () => {
    const trimmed = newBoardName.trim();
    if (!trimmed) return;
    const created = await createBoardAction({ name: trimmed });
    setNewBoardName('');
    setAddingBoard(false);
    if (created) {
      setBoards((prev) => [...prev, created]);
      setSelectedBoardId(created.id);
    }
  };

  const editingCard = React.useMemo(() => {
    if (!board || !editingCardId) return null;
    for (const column of board.columns) {
      const found = column.cards.find((c) => c.id === editingCardId);
      if (found) return found;
    }
    return null;
  }, [board, editingCardId]);

  return (
    <div className="flex flex-col gap-6">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-col gap-1">
          <h1 className="font-heading text-2xl font-semibold tracking-tight text-foreground">
            Kanban
          </h1>
          <p className="text-sm text-muted-foreground">
            Tarefas da equipe — arraste ou use o teclado para mover; mudancas
            aparecem em tempo real.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {boards.length > 0 ? (
            <Select
              aria-label="Selecionar quadro"
              value={selectedBoardId ?? ''}
              onChange={(e) => setSelectedBoardId(e.target.value)}
              className="w-56"
            >
              {boards.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </Select>
          ) : null}

          {canManageStructure ? (
            addingBoard ? (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void addBoard();
                }}
                className="flex items-center gap-2"
              >
                <Input
                  autoFocus
                  value={newBoardName}
                  onChange={(e) => setNewBoardName(e.target.value)}
                  placeholder="Nome do quadro"
                  aria-label="Nome do novo quadro"
                  className="w-48"
                />
                <Button type="submit" size="sm">
                  Criar
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    setAddingBoard(false);
                    setNewBoardName('');
                  }}
                >
                  Cancelar
                </Button>
              </form>
            ) : (
              <Button type="button" variant="outline" size="sm" onClick={() => setAddingBoard(true)}>
                <Plus className="size-4" aria-hidden="true" />
                Novo quadro
              </Button>
            )
          ) : null}
        </div>
      </header>

      {/* Anuncio para leitor de tela do estado de mover por teclado + realtime. */}
      <p role="status" aria-live="polite" className="sr-only">
        {announcement}
      </p>

      {!board ? (
        <p
          role="status"
          className="rounded-lg border border-border bg-card p-8 text-center text-sm text-muted-foreground"
        >
          {loadingBoard
            ? 'Carregando quadro…'
            : boards.length === 0
              ? 'Nenhum quadro ainda. Crie o primeiro para comecar.'
              : 'Selecione um quadro.'}
        </p>
      ) : (
        <Tabs value={view} onValueChange={(value) => setView(value as View)}>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <TabsList>
              <TabsTrigger value="kanban">Kanban</TabsTrigger>
              <TabsTrigger value="list">Lista</TabsTrigger>
            </TabsList>
            <KanbanFilters
              filters={filters}
              members={members}
              labels={labels}
              onChange={setFilters}
            />
          </div>

          <div className="flex items-start gap-4">
            <div ref={boardRef} className="min-w-0 flex-1">
              <TabsContent value="kanban">
                {board.columns.length === 0 ? (
                  <p className="rounded-lg border border-border bg-card p-8 text-center text-sm text-muted-foreground">
                    Este quadro ainda nao tem colunas.
                    {canManageStructure ? ' Adicione a primeira coluna.' : ''}
                  </p>
                ) : (
                  <KanbanBoard
                    board={board}
                    filters={filters}
                    now={now}
                    grabbedCardId={grabbedCardId}
                    canManageStructure={canManageStructure}
                    assigneeName={assigneeName}
                    onCommand={onCommand}
                    onEditCard={setEditingCardId}
                    onDragStart={(id) => (draggingRef.current = id)}
                    onDragEnd={() => (draggingRef.current = null)}
                    onDropCard={onDropCard}
                    onAddCard={(columnId, title) => void addCard(columnId, title)}
                    onAddColumn={(name) => void addColumn(name)}
                  />
                )}
              </TabsContent>
              <TabsContent value="list">
                <BoardListView
                  board={board}
                  filters={filters}
                  now={now}
                  assigneeName={assigneeName}
                  onMoveToColumn={moveToColumn}
                  onEditCard={setEditingCardId}
                />
              </TabsContent>
            </div>

            {editingCard ? (
              <CardEditor
                key={editingCard.id}
                card={editingCard}
                members={members}
                onSave={(patch) => void saveCard(editingCard.id, patch)}
                onDelete={() => void removeCard(editingCard.id)}
                onClose={() => setEditingCardId(null)}
              />
            ) : null}
          </div>
        </Tabs>
      )}
    </div>
  );
}
