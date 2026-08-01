import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { axe } from 'vitest-axe';

import type { BoardDetail, Card, Member } from '@/lib/kanban-types';
import { KanbanWorkspace } from './kanban-workspace';

// --- Server actions mockadas (o BFF nao roda no jsdom) --------------------
const getBoardAction = vi.fn();
const moveCardAction = vi.fn();
const createCardAction = vi.fn();
const createColumnAction = vi.fn();
const createBoardAction = vi.fn();
const updateCardAction = vi.fn();
const deleteCardAction = vi.fn();

vi.mock('@/lib/kanban-actions', () => ({
  getBoardAction: (...a: unknown[]) => getBoardAction(...a),
  moveCardAction: (...a: unknown[]) => moveCardAction(...a),
  createCardAction: (...a: unknown[]) => createCardAction(...a),
  createColumnAction: (...a: unknown[]) => createColumnAction(...a),
  createBoardAction: (...a: unknown[]) => createBoardAction(...a),
  updateCardAction: (...a: unknown[]) => updateCardAction(...a),
  deleteCardAction: (...a: unknown[]) => deleteCardAction(...a),
}));

// --- EventSource falso: o SSE de realtime nao existe em jsdom --------------
class MockEventSource {
  static instances: MockEventSource[] = [];
  onopen: ((e: Event) => void) | null = null;
  onmessage: ((e: MessageEvent) => void) | null = null;
  onerror: ((e: Event) => void) | null = null;
  constructor(readonly url: string) {
    MockEventSource.instances.push(this);
  }
  close(): void {}
  emit(data: unknown): void {
    this.onmessage?.({ data: JSON.stringify(data) } as MessageEvent);
  }
  static last(): MockEventSource {
    return MockEventSource.instances[MockEventSource.instances.length - 1];
  }
}

const MEMBERS: Member[] = [
  { userId: 'u1', name: 'Alice', email: 'alice@x.com', role: 'operator' },
];

function card(overrides: Partial<Card>): Card {
  return {
    id: overrides.id ?? 'c',
    boardId: 'b1',
    columnId: overrides.columnId ?? 'todo',
    title: 'Tarefa',
    description: null,
    assigneeId: null,
    dueDate: null,
    priority: 'medium',
    labels: [],
    position: overrides.position ?? 0,
    createdBy: null,
    ...overrides,
  };
}

function board(): BoardDetail {
  return {
    id: 'b1',
    name: 'Sprint',
    description: null,
    projectId: null,
    columns: [
      {
        id: 'todo',
        boardId: 'b1',
        name: 'To Do',
        position: 0,
        cards: [
          card({ id: 'a', columnId: 'todo', position: 0, title: 'Escrever copy', assigneeId: 'u1' }),
          card({ id: 'b', columnId: 'todo', position: 1, title: 'Revisar arte' }),
        ],
      },
      {
        id: 'done',
        boardId: 'b1',
        name: 'Done',
        position: 1,
        cards: [card({ id: 'x', columnId: 'done', position: 0, title: 'Publicar' })],
      },
    ],
  };
}

function renderWorkspace() {
  return render(
    <KanbanWorkspace
      boards={[{ id: 'b1', name: 'Sprint', description: null, projectId: null }]}
      members={MEMBERS}
      initialBoard={board()}
      canManageStructure
    />,
  );
}

function columnCardIds(columnName: string): string[] {
  const region = screen.getByRole('region', { name: `Coluna ${columnName}` });
  return [...region.querySelectorAll('[data-card-id]')].map(
    (el) => el.getAttribute('data-card-id') ?? '',
  );
}

describe('KanbanWorkspace', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    MockEventSource.instances = [];
    (window as unknown as { EventSource: typeof EventSource }).EventSource =
      MockEventSource as unknown as typeof EventSource;
    getBoardAction.mockResolvedValue(board());
    moveCardAction.mockResolvedValue(card({ id: 'a' }));
  });

  afterEach(() => {
    delete (window as unknown as { EventSource?: unknown }).EventSource;
  });

  it('mover um card por teclado reordena e persiste via moveCardAction', async () => {
    renderWorkspace();
    expect(columnCardIds('To Do')).toEqual(['a', 'b']);

    const grip = screen.getByRole('button', { name: /Mover Escrever copy/i });
    grip.focus();

    // Enter "pega" o card.
    fireEvent.keyDown(grip, { key: 'Enter' });
    expect(grip).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('status')).toHaveTextContent(/pego/i);

    // Seta para baixo reordena localmente (otimista).
    fireEvent.keyDown(grip, { key: 'ArrowDown' });
    expect(columnCardIds('To Do')).toEqual(['b', 'a']);

    // Enter solta e persiste na nova posicao.
    fireEvent.keyDown(grip, { key: 'Enter' });
    await waitFor(() =>
      expect(moveCardAction).toHaveBeenCalledWith('b1', 'a', {
        columnId: 'todo',
        position: 1,
      }),
    );
  });

  it('Esc cancela o movimento e restaura a ordem original', async () => {
    renderWorkspace();
    const grip = screen.getByRole('button', { name: /Mover Escrever copy/i });
    grip.focus();

    fireEvent.keyDown(grip, { key: 'Enter' });
    fireEvent.keyDown(grip, { key: 'ArrowDown' });
    expect(columnCardIds('To Do')).toEqual(['b', 'a']);

    fireEvent.keyDown(grip, { key: 'Escape' });
    expect(columnCardIds('To Do')).toEqual(['a', 'b']);
    expect(moveCardAction).not.toHaveBeenCalled();
    expect(screen.getByRole('status')).toHaveTextContent(/cancelad/i);
  });

  it('alterna entre Kanban e Lista', async () => {
    renderWorkspace();
    expect(screen.getByRole('region', { name: 'Coluna To Do' })).toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: 'Lista' }));
    expect(await screen.findByRole('table')).toBeInTheDocument();
    // A tabela lista as tarefas dos dois estagios.
    expect(screen.getByText('Escrever copy')).toBeInTheDocument();
    expect(screen.getByText('Publicar')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: 'Kanban' }));
    expect(await screen.findByRole('region', { name: 'Coluna To Do' })).toBeInTheDocument();
  });

  it('filtro de responsavel esconde os cards que nao batem', () => {
    renderWorkspace();
    expect(columnCardIds('To Do')).toEqual(['a', 'b']);

    fireEvent.change(screen.getByLabelText('Responsavel'), { target: { value: 'u1' } });

    // So o card de Alice (a) fica; o sem responsavel (b) some.
    expect(columnCardIds('To Do')).toEqual(['a']);
    expect(screen.queryByText('Revisar arte')).not.toBeInTheDocument();
  });

  it('evento de realtime do board atual dispara refetch e reflete a mudanca', async () => {
    renderWorkspace();
    expect(getBoardAction).not.toHaveBeenCalled();

    const updated = board();
    updated.columns[1].cards.push(
      card({ id: 'z', columnId: 'done', position: 1, title: 'Tarefa nova de outra sessao' }),
    );
    getBoardAction.mockResolvedValueOnce(updated);

    MockEventSource.last().emit({
      type: 'kanban.card.created',
      eventId: 'e1',
      payload: { boardId: 'b1' },
    });

    expect(
      await screen.findByText('Tarefa nova de outra sessao'),
    ).toBeInTheDocument();
    expect(getBoardAction).toHaveBeenCalledWith('b1');
  });

  it('ignora evento de realtime de OUTRO board', async () => {
    renderWorkspace();
    MockEventSource.last().emit({
      type: 'kanban.card.moved',
      eventId: 'e2',
      payload: { boardId: 'outro-board' },
    });
    // Debounce curto; da tempo de refetch se fosse disparar.
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(getBoardAction).not.toHaveBeenCalled();
  });

  it('nao tem violacoes de acessibilidade', async () => {
    const { container } = renderWorkspace();
    await screen.findByRole('region', { name: 'Coluna To Do' });
    expect(await axe(container)).toHaveNoViolations();
  });
});
