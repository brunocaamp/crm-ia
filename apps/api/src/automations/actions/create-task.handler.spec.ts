import { NotFoundException } from '@nestjs/common';
import { Role } from '../../authz/role';
import { TenantContextService } from '../../context/tenant-context.service';
import type { CardsService } from '../../kanban/cards.service';
import type { ColumnsService } from '../../kanban/columns.service';
import type { AutomationSpec } from '../spec/automation-spec';
import type { ActionContext } from './action-handler';
import { CreateTaskActionHandler } from './create-task.handler';

const BOARD = '11111111-1111-4111-8111-111111111111';

function context(
  action: AutomationSpec['action'],
  actorUserId: string | null = 'user-1',
): ActionContext {
  return {
    tenantId: 'tenant-A',
    automationId: 'auto-1',
    automationName: 'CPL alto',
    runId: 'run-1',
    actionId: 'action-1',
    spec: {
      trigger: { type: 'cron', expression: '0 9 * * *' },
      source: 'meta_ads',
      metric: 'cpa',
      condition: { operator: 'gt', threshold: 50 },
      action,
      channels: [],
      scope: {},
    },
    observedValue: 75,
    summary: 'CPA / CPL (Meta Ads) ficou em 75 e passou de 50.',
    ownerUserId: actorUserId,
    actorUserId,
  };
}

function build(
  options: { columns?: { id: string; name: string }[] | 'notfound' } = {},
) {
  const tenantContext = new TenantContextService();
  // Captura o principal ATIVO no momento da escrita: e o que prova que o
  // worker estabeleceu contexto em vez de escrever sem tenant.
  const seen: { tenantId: string; userId: string; role: Role }[] = [];

  const list = jest.fn(() => {
    if (options.columns === 'notfound') {
      return Promise.reject(new NotFoundException('Board nao encontrado'));
    }
    return Promise.resolve(
      options.columns ?? [
        { id: 'col-1', name: 'A fazer' },
        { id: 'col-2', name: 'Feito' },
      ],
    );
  });
  const columns = { list } as unknown as ColumnsService;

  const create = jest.fn((boardId: string, dto: { title: string }) => {
    const principal = tenantContext.getPrincipal();
    if (principal) seen.push(principal);
    return Promise.resolve({ id: 'card-1', boardId, title: dto.title });
  });
  const cards = { create } as unknown as CardsService;

  return {
    handler: new CreateTaskActionHandler(cards, columns, tenantContext),
    create,
    seen,
  };
}

describe('CreateTaskActionHandler', () => {
  it('cria o card na PRIMEIRA coluna do quadro, com o resumo na descricao', async () => {
    const t = build();
    const result = await t.handler.execute(
      context({ type: 'create_task', boardId: BOARD, title: 'Revisar CPL' }),
    );

    expect(t.create).toHaveBeenCalledWith(BOARD, {
      columnId: 'col-1',
      title: 'Revisar CPL',
      description: 'CPA / CPL (Meta Ads) ficou em 75 e passou de 50.',
      priority: 'high',
    });
    expect(result.cardId).toBe('card-1');
  });

  it('sem titulo, usa o nome da automacao', async () => {
    const t = build();
    await t.handler.execute(context({ type: 'create_task', boardId: BOARD }));
    expect(t.create.mock.calls[0][1].title).toBe('Automacao: CPL alto');
  });

  it('🔒 escreve DENTRO de um contexto de tenant estabelecido pelo worker', async () => {
    const t = build();
    await t.handler.execute(
      context({ type: 'create_task', boardId: BOARD }, 'user-42'),
    );
    // Menor privilegio: papel USER (CRUD de card e Role.USER na F3-T1).
    expect(t.seen).toEqual([
      { tenantId: 'tenant-A', userId: 'user-42', role: Role.USER },
    ]);
  });

  it('sem boardId falha claro (nao escolhe um quadro qualquer)', async () => {
    const t = build();
    await expect(
      t.handler.execute(context({ type: 'create_task' })),
    ).rejects.toThrow(/boardId/);
    expect(t.create).not.toHaveBeenCalled();
  });

  it('quadro de outro workspace/inexistente vira motivo de negocio', async () => {
    const t = build({ columns: 'notfound' });
    await expect(
      t.handler.execute(context({ type: 'create_task', boardId: BOARD })),
    ).rejects.toThrow(/quadro do Kanban nao encontrado/);
  });

  it('🔴 sem ator, falha com motivo (nunca escreve com principal vazio)', async () => {
    // Acontece quando quem criou a automacao saiu do workspace
    // (`created_by` e SET NULL) numa execucao autonoma: um id vazio viraria
    // `created_by = ''` numa coluna uuid e estouraria como erro de banco.
    const t = build();
    await expect(
      t.handler.execute(context({ type: 'create_task', boardId: BOARD }, null)),
    ).rejects.toThrow(/sem responsavel/);
    expect(t.create).not.toHaveBeenCalled();
    expect(t.seen).toEqual([]);
  });

  it('quadro sem colunas falha em vez de inventar uma', async () => {
    const t = build({ columns: [] });
    await expect(
      t.handler.execute(context({ type: 'create_task', boardId: BOARD })),
    ).rejects.toThrow(/nao tem colunas/);
  });
});
