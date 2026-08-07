import { Injectable, NotFoundException } from '@nestjs/common';
import { Role } from '../../authz/role';
import { TenantContextService } from '../../context/tenant-context.service';
import { CardsService } from '../../kanban/cards.service';
import { ColumnsService } from '../../kanban/columns.service';
import {
  ActionExecutionError,
  type ActionContext,
  type ActionHandler,
  type ActionResult,
} from './action-handler';

// Ação `create_task` (F3-T6): cria um card no Kanban da F3-T1.
//
// 🔴 REUSA `CardsService`/`ColumnsService` em vez de escrever na tabela: as
// regras de posição contígua, validação de coluna e o evento `kanban.card.created`
// (que alimenta o realtime da F3-T2) vivem lá. Um segundo caminho de escrita
// divergiria na primeira mudança.
//
// Esses serviços leem o tenant do `TenantContextService` (são de request), e o
// worker não tem request — então ele ESTABELECE o contexto explicitamente com
// um principal derivado da ação: o ator (criador da automação ou aprovador),
// com papel `USER` (menor privilégio; CRUD de card é Role.USER na F3-T1). O
// contexto nunca é herdado de outra request.
@Injectable()
export class CreateTaskActionHandler implements ActionHandler {
  readonly actionType = 'create_task';

  constructor(
    private readonly cards: CardsService,
    private readonly columns: ColumnsService,
    private readonly tenantContext: TenantContextService,
  ) {}

  async execute(context: ActionContext): Promise<ActionResult> {
    const { spec } = context;
    if (spec.action.type !== 'create_task') {
      throw new ActionExecutionError('acao nao e create_task');
    }
    const boardId = spec.action.boardId;
    if (!boardId) {
      // Sem board a tarefa não tem onde nascer. Falhar claro é melhor que
      // escolher um quadro qualquer em nome do usuário.
      throw new ActionExecutionError(
        'acao create_task sem `boardId`: defina o quadro na automacao',
      );
    }

    // O contexto do worker precisa de um principal REAL: um id vazio viraria
    // `created_by = ''` numa coluna uuid e estouraria como erro de banco,
    // mascarado como "falha inesperada". Acontece quando o dono da automação
    // foi removido do workspace (`created_by` é SET NULL) numa execução
    // autônoma — falhar com motivo é melhor que criar card sem responsável.
    if (!context.actorUserId) {
      throw new ActionExecutionError(
        'acao sem responsavel: quem criou a automacao nao esta mais neste workspace',
      );
    }

    const title =
      spec.action.title ?? `Automacao: ${context.automationName}`.slice(0, 200);

    return this.tenantContext.run(
      {
        tenantId: context.tenantId,
        userId: context.actorUserId,
        role: Role.USER,
      },
      async () => {
        // Só o 404 vira mensagem de negócio; qualquer outra falha sobe como é
        // (mascarar um erro de banco como "quadro nao encontrado" mentiria na
        // trilha de auditoria).
        const boardColumns = await this.columns.list(boardId).catch((error) => {
          if (error instanceof NotFoundException) {
            throw new ActionExecutionError(
              'quadro do Kanban nao encontrado neste workspace',
            );
          }
          throw error;
        });
        // Primeira coluna do quadro = a entrada do fluxo (a lista já vem
        // ordenada por posição na F3-T1).
        const target = boardColumns[0];
        if (!target) {
          throw new ActionExecutionError(
            'o quadro nao tem colunas: crie ao menos uma antes de automatizar',
          );
        }

        const card = await this.cards.create(boardId, {
          columnId: target.id,
          title,
          description: context.summary,
          priority: 'high',
        });
        return {
          detail: `card criado em ${target.name}`,
          boardId,
          columnId: target.id,
          cardId: card.id,
        };
      },
    );
  }
}
