import { KanbanWorkspace } from '@/components/kanban/kanban-workspace';
import { ModulePlaceholder } from '@/components/shell/module-placeholder';
import { apiFetch } from '@/lib/api';
import { verifySession } from '@/lib/dal';
import { roleSatisfies, Role } from '@/lib/rbac';
import type { BoardDetail, BoardSummary, Member } from '@/lib/kanban-types';

// Server Component do modulo Kanban (F3-T2). Busca os boards + membros do tenant
// (para o seletor/filtro de responsavel) e o detalhe do primeiro board, tudo
// server-side. O papel da sessao decide o gating de criacao de board/coluna (o
// backend continua sendo a fonte de verdade via @Roles). Sem board -> placeholder.
export default async function KanbanPage() {
  const [session, boardsRes, membersRes] = await Promise.all([
    verifySession(),
    apiFetch<BoardSummary[]>('/boards'),
    apiFetch<Member[]>('/tenants/current/members'),
  ]);

  const boards = boardsRes.ok && boardsRes.data ? boardsRes.data : [];
  const members = membersRes.ok && membersRes.data ? membersRes.data : [];
  const canManageStructure = roleSatisfies(session.role, Role.OPERATOR);

  if (boards.length === 0 && !canManageStructure) {
    return (
      <ModulePlaceholder
        title="Kanban"
        description="Nenhum quadro ainda. Peca a um operador ou gestor da equipe para criar o primeiro quadro de tarefas."
      />
    );
  }

  const initialBoardRes =
    boards.length > 0 ? await apiFetch<BoardDetail>(`/boards/${boards[0].id}`) : null;
  const initialBoard = initialBoardRes?.ok ? initialBoardRes.data : null;

  return (
    <KanbanWorkspace
      boards={boards}
      members={members}
      initialBoard={initialBoard}
      canManageStructure={canManageStructure}
    />
  );
}
