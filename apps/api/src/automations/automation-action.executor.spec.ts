import { ConflictException, ForbiddenException } from '@nestjs/common';
import { Role } from '../authz/role';
import type { NotificationsService } from '../notifications/notifications.service';
import type { ActionPolicyService } from './action-policy.service';
import type { CreateTaskActionHandler } from './actions/create-task.handler';
import { ActionExecutionError } from './actions/action-handler';
import type { NotifyActionHandler } from './actions/notify.handler';
import { AutomationActionExecutor } from './automation-action.executor';
import type {
  AutomationActionRow,
  AutomationActionsService,
  RecordActionInput,
} from './automation-actions.service';
import type { AutomationLookupService } from './automation-lookup.service';
import type { AutomationRecipientsService } from './automation-recipients.service';
import type { AutomationRunsService } from './automation-runs.service';
import { resolveActionPolicy, type HitlLevel } from './runtime/action-policy';
import type { AutomationSpec } from './spec/automation-spec';

// 🔒 O portao de efeito colateral. Cada teste aqui responde "isto pode
// acontecer sozinho?" — se algum passar a falhar, alguma coisa passou a rodar
// sem autorizacao.

const TENANT = 'tenant-A';
const OWNER = 'user-owner';

function spec(overrides: Partial<AutomationSpec> = {}): AutomationSpec {
  return {
    trigger: { type: 'cron', expression: '0 9 * * *' },
    source: 'meta_ads',
    metric: 'spend',
    condition: {
      operator: 'gt',
      threshold: 1000,
      filters: { level: 'account' },
    },
    action: { type: 'notify', message: 'gasto alto' },
    channels: ['in_app'],
    scope: {},
    ...overrides,
  };
}

interface BuildOptions {
  level?: HitlLevel;
  minApproverRole?: Role;
  spec?: AutomationSpec;
  handlerError?: Error;
  createdBy?: string | null;
}

function build(options: BuildOptions = {}) {
  const runSpec = options.spec ?? spec();
  const run = {
    id: 'run-1',
    automationId: 'auto-1',
    spec: runSpec,
    observedValue: 1500,
    checkpoint: {
      stage: 'evaluated',
      window: {
        from: '2026-08-04T00:00:00.000Z',
        to: '2026-08-05T00:00:00.000Z',
      },
      warnings: [],
    },
  };
  const runs = {
    findOne: jest.fn(() => Promise.resolve(run)),
  } as unknown as AutomationRunsService;

  const lookup = {
    find: jest.fn(() =>
      Promise.resolve({
        id: 'auto-1',
        name: 'CPL alto',
        createdBy: options.createdBy === undefined ? OWNER : options.createdBy,
      }),
    ),
  } as unknown as AutomationLookupService;

  // Ledger em memoria que honra a UNIQUE por run (idempotencia).
  const rows = new Map<string, AutomationActionRow>();
  let seq = 0;
  const record = jest.fn((_t: string, input: RecordActionInput) => {
    const existing = rows.get(input.runId);
    if (existing) return Promise.resolve({ action: existing, created: false });
    seq += 1;
    const action = {
      id: `action-${seq}`,
      tenantId: TENANT,
      automationId: input.automationId,
      runId: input.runId,
      actionType: input.actionType,
      risk: input.risk,
      hitlLevel: input.hitlLevel,
      minApproverRole: input.minApproverRole,
      status: input.status,
      payload: input.payload,
      actorUserId: input.actorUserId ?? null,
    } as AutomationActionRow;
    rows.set(input.runId, action);
    return Promise.resolve({ action, created: true });
  });
  const patch = (id: string, patchValues: Partial<AutomationActionRow>) => {
    const found = [...rows.values()].find((row) => row.id === id)!;
    Object.assign(found, patchValues);
    return Promise.resolve(found);
  };
  // Os claims sao UPDATE condicional no banco: aqui o fake honra a MESMA
  // condicao (status pendente + a guarda), senao o teste de concorrencia
  // passaria por um motivo que a producao nao tem.
  const claim = (
    id: string,
    guard: (row: AutomationActionRow) => boolean,
    patchValues: Partial<AutomationActionRow>,
  ) => {
    const found = [...rows.values()].find((row) => row.id === id)!;
    if (found.status !== 'pending' || !guard(found)) {
      return Promise.resolve(null);
    }
    Object.assign(found, patchValues);
    return Promise.resolve(found);
  };
  const actions = {
    record,
    findOne: jest.fn((_t: string, id: string) =>
      Promise.resolve([...rows.values()].find((row) => row.id === id)!),
    ),
    markExecuted: jest.fn(
      (
        _t: string,
        id: string,
        result: Record<string, unknown>,
        actor: string | null,
      ) => patch(id, { status: 'executed', result, actorUserId: actor }),
    ),
    markFailed: jest.fn((_t: string, id: string, error: string) =>
      patch(id, { status: 'failed', error }),
    ),
    markUnsupported: jest.fn((_t: string, id: string, error: string) =>
      patch(id, { status: 'unsupported', error }),
    ),
    claimForApproval: jest.fn((_t: string, id: string, by: string) =>
      claim(id, (row) => row.decidedBy == null, {
        decidedBy: by,
        decidedAt: new Date(),
      }),
    ),
    claimRejection: jest.fn(
      (_t: string, id: string, by: string, reason: string | null) =>
        claim(id, (row) => row.decidedBy == null, {
          status: 'rejected',
          decidedBy: by,
          error: reason,
        }),
    ),
    claimExecution: jest.fn((_t: string, id: string) =>
      claim(id, (row) => row.executedAt == null, { executedAt: new Date() }),
    ),
  } as unknown as AutomationActionsService;

  const policy = resolveActionPolicy(runSpec.action.type, {
    level: options.level ?? 'approve',
    minApproverRole: options.minApproverRole ?? Role.OPERATOR,
  });
  const policies = {
    resolve: jest.fn(() => Promise.resolve(policy)),
  } as unknown as ActionPolicyService;

  const created: { kind: string; userIds: readonly string[] }[] = [];
  const notifications = {
    createMany: jest.fn(
      (_t: string, userIds: readonly string[], input: { kind: string }) => {
        created.push({ kind: input.kind, userIds });
        return Promise.resolve([]);
      },
    ),
  } as unknown as NotificationsService;

  const recipients = {
    approvers: jest.fn(() =>
      Promise.resolve([{ userId: 'user-manager', role: Role.MANAGER }]),
    ),
    forAutomation: jest.fn(() =>
      Promise.resolve([{ userId: OWNER, role: Role.OPERATOR }]),
    ),
  } as unknown as AutomationRecipientsService;

  const notifyExecute = jest.fn(() => {
    if (options.handlerError) return Promise.reject(options.handlerError);
    return Promise.resolve({ detail: 'notificado' });
  });
  const notify = {
    actionType: 'notify',
    execute: notifyExecute,
  } as unknown as NotifyActionHandler;
  const taskExecute = jest.fn(() => Promise.resolve({ detail: 'card criado' }));
  const createTask = {
    actionType: 'create_task',
    execute: taskExecute,
  } as unknown as CreateTaskActionHandler;

  const executor = new AutomationActionExecutor(
    runs,
    lookup,
    actions,
    policies,
    notifications,
    recipients,
    notify,
    createTask,
  );
  return {
    executor,
    notifyExecute,
    taskExecute,
    notifications: created,
    actions,
  };
}

describe('AutomationActionExecutor — degraus da escada', () => {
  it('🔒 `approve` (default): NADA executa; a acao fica pendente e avisa os aprovadores', async () => {
    const t = build({ level: 'approve' });

    const action = await t.executor.handleRequest(TENANT, 'run-1');

    expect(t.notifyExecute).not.toHaveBeenCalled();
    expect(action.status).toBe('pending');
    expect(t.notifications[0]).toEqual({
      kind: 'automation.approval',
      userIds: ['user-manager'],
    });
  });

  it('🔒 `suggest`: nunca executa, e avisa o dono da automacao', async () => {
    const t = build({ level: 'suggest' });

    const action = await t.executor.handleRequest(TENANT, 'run-1');

    expect(t.notifyExecute).not.toHaveBeenCalled();
    expect(action.status).toBe('suggested');
    expect(t.notifications[0].kind).toBe('automation.suggestion');
  });

  it('`autonomous`: executa na hora, assinado pelo criador da automacao', async () => {
    const t = build({ level: 'autonomous' });

    const action = await t.executor.handleRequest(TENANT, 'run-1');

    expect(t.notifyExecute).toHaveBeenCalledTimes(1);
    expect(action.status).toBe('executed');
    expect(action.actorUserId).toBe(OWNER);
  });

  it('a acao congela o nivel e o papel aplicados no momento do pedido', async () => {
    const t = build({ level: 'approve', minApproverRole: Role.ADMIN });
    const action = await t.executor.handleRequest(TENANT, 'run-1');
    expect(action.hitlLevel).toBe('approve');
    expect(action.minApproverRole).toBe(Role.ADMIN);
    expect(action.risk).toBe('low');
  });

  it('🔒 tipo nao suportado nunca executa (webhook fica `unsupported`)', async () => {
    const t = build({
      level: 'autonomous',
      spec: spec({ action: { type: 'webhook', url: 'https://exemplo.com' } }),
    });

    const action = await t.executor.handleRequest(TENANT, 'run-1');

    expect(t.notifyExecute).not.toHaveBeenCalled();
    expect(t.taskExecute).not.toHaveBeenCalled();
    expect(action.status).toBe('unsupported');
  });

  it('🔴 idempotencia: o mesmo pedido nao produz efeito duas vezes', async () => {
    const t = build({ level: 'autonomous' });

    await t.executor.handleRequest(TENANT, 'run-1');
    const second = await t.executor.handleRequest(TENANT, 'run-1');

    expect(t.notifyExecute).toHaveBeenCalledTimes(1);
    expect(second.status).toBe('executed');
  });

  it('🔴 acao autonoma interrompida entre registrar e executar e RETOMADA', async () => {
    // A linha nasce `pending` e so depois executa. Se o processo cai nessa
    // janela, o redelivery cairia no "ja registrada" e a acao ficaria presa
    // para sempre: o clique manual devolve 409 porque o degrau congelado e
    // `autonomous`, nao `approve`. Retomar e o unico caminho de recuperacao.
    const t = build({ level: 'autonomous' });
    await t.actions.record(TENANT, {
      automationId: 'auto-1',
      runId: 'run-1',
      actionType: 'notify',
      risk: 'low',
      hitlLevel: 'autonomous',
      minApproverRole: Role.OPERATOR,
      status: 'pending',
      payload: {},
      actorUserId: OWNER,
    });

    const action = await t.executor.handleRequest(TENANT, 'run-1');

    expect(t.notifyExecute).toHaveBeenCalledTimes(1);
    expect(action.status).toBe('executed');
    expect(action.actorUserId).toBe(OWNER);
  });

  it('🔒 a retomada NAO reabre uma acao ja resolvida', async () => {
    const t = build({ level: 'autonomous' });
    await t.executor.handleRequest(TENANT, 'run-1');

    const again = await t.executor.handleRequest(TENANT, 'run-1');

    expect(t.notifyExecute).toHaveBeenCalledTimes(1);
    expect(again.status).toBe('executed');
  });

  it('🔒 pendencia de APROVACAO nunca e retomada pelo redelivery', async () => {
    const t = build({ level: 'approve' });
    await t.executor.handleRequest(TENANT, 'run-1');

    const again = await t.executor.handleRequest(TENANT, 'run-1');

    expect(t.notifyExecute).not.toHaveBeenCalled();
    expect(again.status).toBe('pending');
  });

  it('falha do handler vira `failed` com motivo, sem relancar', async () => {
    const t = build({
      level: 'autonomous',
      handlerError: new ActionExecutionError('nenhum destinatario'),
    });

    const action = await t.executor.handleRequest(TENANT, 'run-1');

    expect(action.status).toBe('failed');
    expect(action.error).toBe('nenhum destinatario');
  });

  it('🔒 erro inesperado nao vaza detalhe na trilha', async () => {
    const t = build({
      level: 'autonomous',
      handlerError: new Error('connect ECONNREFUSED 10.0.0.1:5432'),
    });

    const action = await t.executor.handleRequest(TENANT, 'run-1');

    expect(action.error).toBe('falha inesperada ao executar a acao');
  });
});

describe('AutomationActionExecutor — aprovacao de 1 clique', () => {
  async function pending(options: BuildOptions = {}) {
    const t = build({ level: 'approve', ...options });
    await t.executor.handleRequest(TENANT, 'run-1');
    return t;
  }

  it('aprovar executa e grava QUEM autorizou', async () => {
    const t = await pending();

    const action = await t.executor.approve(TENANT, 'action-1', {
      userId: 'user-manager',
      role: Role.MANAGER,
    });

    expect(t.notifyExecute).toHaveBeenCalledTimes(1);
    expect(action.status).toBe('executed');
    expect(action.decidedBy).toBe('user-manager');
    expect(action.actorUserId).toBe('user-manager');
  });

  it('🔒 papel insuficiente: 403 e NADA executa', async () => {
    const t = await pending({ minApproverRole: Role.MANAGER });

    await expect(
      t.executor.approve(TENANT, 'action-1', {
        userId: 'user-op',
        role: Role.OPERATOR,
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(t.notifyExecute).not.toHaveBeenCalled();
  });

  it('rejeitar registra a decisao e nao executa', async () => {
    const t = await pending();

    const action = await t.executor.reject(
      TENANT,
      'action-1',
      { userId: 'user-manager', role: Role.MANAGER },
      'nao procede',
    );

    expect(action.status).toBe('rejected');
    expect(t.notifyExecute).not.toHaveBeenCalled();
  });

  it('acao ja resolvida nao pode ser aprovada de novo (409)', async () => {
    const t = await pending();
    await t.executor.approve(TENANT, 'action-1', {
      userId: 'user-manager',
      role: Role.MANAGER,
    });

    await expect(
      t.executor.approve(TENANT, 'action-1', {
        userId: 'user-manager',
        role: Role.MANAGER,
      }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(t.notifyExecute).toHaveBeenCalledTimes(1);
  });

  it('🔴 dois cliques simultaneos executam UMA vez', async () => {
    // Ler "esta pendente" e gravar a decisao precisam ser o mesmo comando: com
    // leitura antes e escrita depois, os dois aprovadores passam pela checagem
    // e o efeito colateral (e-mail, card) acontece duas vezes. A UNIQUE por run
    // so cobre o redelivery do evento, nao o clique.
    const t = await pending();
    const click = () =>
      t.executor.approve(TENANT, 'action-1', {
        userId: 'user-manager',
        role: Role.MANAGER,
      });

    const outcomes = await Promise.allSettled([click(), click()]);

    expect(t.notifyExecute).toHaveBeenCalledTimes(1);
    expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
    const rejected = outcomes.find((o) => o.status === 'rejected');
    expect(rejected?.reason).toBeInstanceOf(ConflictException);
  });

  it('🔴 dois cliques simultaneos em lados opostos: uma decisao so vale', async () => {
    const t = await pending();
    const approver = { userId: 'user-manager', role: Role.MANAGER };

    const outcomes = await Promise.allSettled([
      t.executor.approve(TENANT, 'action-1', approver),
      t.executor.reject(TENANT, 'action-1', approver, 'nao procede'),
    ]);

    expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
  });

  it('🔒 SUGESTAO nunca vira execucao, nem por um admin', async () => {
    const t = build({ level: 'suggest' });
    await t.executor.handleRequest(TENANT, 'run-1');

    await expect(
      t.executor.approve(TENANT, 'action-1', {
        userId: 'user-admin',
        role: Role.ADMIN,
      }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(t.notifyExecute).not.toHaveBeenCalled();
  });
});
