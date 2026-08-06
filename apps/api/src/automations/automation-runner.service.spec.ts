import type {
  MetricQueryService,
  ValueResult,
} from '../metrics/metric-query.service';
import type { ProjectScopeService } from '../metrics/project-scope.service';
import type { MetricQueryRequest } from '../metrics/query/metric-plan';
import type {
  AutomationActionRequest,
  AutomationActionSink,
} from './automation-action.sink';
import { AutomationRunnerService } from './automation-runner.service';
import type {
  AutomationRunRow,
  AutomationRunsService,
  RunCheckpoint,
} from './automation-runs.service';
import type { AutomationKillSwitchService } from './kill-switch.service';
import type { AutomationSpec } from './spec/automation-spec';

// Executor de UMA automação (F3-T5). Tudo em fake: o que se prova aqui é a
// MECÂNICA — retomada por checkpoint, guardrails, e que nada externo acontece
// quando a condição não bate.

const TENANT = 'tenant-A';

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

function runRow(overrides: Partial<AutomationRunRow> = {}): AutomationRunRow {
  return {
    id: 'run-1',
    tenantId: TENANT,
    automationId: 'auto-1',
    automationVersion: 1,
    spec: spec(),
    triggerKind: 'cron',
    dedupeKey: 'cron:2026-08-05T09:00',
    status: 'running',
    attempts: 1,
    checkpoint: null,
    observedValue: null,
    conditionMet: null,
    costUsd: 0,
    skipReason: null,
    lastError: null,
    scheduledAt: new Date('2026-08-05T09:00:00Z'),
    startedAt: new Date(),
    finishedAt: null,
    heartbeatAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

function valueResult(value: number | null): ValueResult {
  return {
    metric: { id: 'spend' } as ValueResult['metric'],
    value,
    components: { spend: value },
    sources: ['meta_ads'],
    from: '2026-08-04T00:00:00.000Z',
    to: '2026-08-05T00:00:00.000Z',
    warnings: ['soma sem conversao de moeda'],
  };
}

interface BuildOptions {
  run?: AutomationRunRow | null;
  value?: number | null;
  stopped?: boolean;
  sinkCost?: number;
  sinkDelayMs?: number;
  metricError?: Error;
}

function build(options: BuildOptions = {}) {
  const markRunning = jest.fn(() =>
    Promise.resolve(options.run === undefined ? runRow() : options.run),
  );
  const markSucceeded = jest.fn(() => Promise.resolve());
  const markSkipped = jest.fn(() => Promise.resolve());
  const markFailed = jest.fn(() => Promise.resolve());
  const saveCheckpoint = jest.fn(() => Promise.resolve());
  const runs = {
    markRunning,
    markSucceeded,
    markSkipped,
    markFailed,
    saveCheckpoint,
  } as unknown as AutomationRunsService;

  // `in` e nao `??`: `value: null` (sem dado) e um caso de teste, nao ausencia.
  const observed = 'value' in options ? (options.value as number | null) : 1500;
  // Os pedidos ficam capturados numa lista tipada (em vez de `mock.calls`).
  const metricRequests: MetricQueryRequest[] = [];
  const value = jest.fn((...args: [string, MetricQueryRequest]) => {
    metricRequests.push(args[1]);
    if (options.metricError) return Promise.reject(options.metricError);
    return Promise.resolve(valueResult(observed));
  });
  const metrics = { value } as unknown as MetricQueryService;

  const resolve = jest.fn(() => Promise.resolve([]));
  const scopes = { resolve } as unknown as ProjectScopeService;

  const stoppedFor = jest.fn(() =>
    Promise.resolve(
      options.stopped
        ? {
            stopped: true,
            scope: 'tenant' as const,
            reason: 'parado pelo admin',
          }
        : { stopped: false, scope: null, reason: null },
    ),
  );
  const killSwitch = {
    stoppedFor,
  } as unknown as AutomationKillSwitchService;

  const dispatched: AutomationActionRequest[] = [];
  const dispatch = jest.fn(async (request: AutomationActionRequest) => {
    dispatched.push(request);
    if (options.sinkDelayMs) {
      await new Promise((done) => setTimeout(done, options.sinkDelayMs));
    }
    return {
      delivered: false,
      detail: 'publicado no bus',
      costUsd: options.sinkCost ?? 0,
    };
  });
  const sink = { dispatch } as unknown as AutomationActionSink;

  const service = new AutomationRunnerService(
    runs,
    metrics,
    scopes,
    killSwitch,
    sink,
  );
  return {
    service,
    markSucceeded,
    markSkipped,
    markFailed,
    saveCheckpoint,
    value,
    dispatch,
    metricRequests,
    dispatched,
  };
}

describe('AutomationRunnerService', () => {
  const original = { ...process.env };
  afterEach(() => {
    process.env = { ...original };
  });

  it('condicao satisfeita: despacha a acao e conclui', async () => {
    const t = build({ value: 1500 });
    const outcome = await t.service.run(TENANT, 'run-1');

    expect(outcome).toEqual({
      status: 'succeeded',
      conditionMet: true,
      observedValue: 1500,
    });
    expect(t.dispatch).toHaveBeenCalledTimes(1);
    // O texto que vai para a notificacao e DETERMINISTICO, montado da spec.
    expect(t.dispatched[0].summary).toContain('1.500');
    expect(t.markSucceeded).toHaveBeenCalled();
  });

  it('avalia a janela do horario AGENDADO, nao a de hoje', async () => {
    // Um run redelivrado horas depois precisa avaliar a janela do disparo dele.
    const t = build({ value: 10 });
    await t.service.run(TENANT, 'run-1');
    const request = t.metricRequests[0];
    expect(request.to.toISOString()).toBe('2026-08-05T00:00:00.000Z');
    expect(request.from.toISOString()).toBe('2026-08-04T00:00:00.000Z');
  });

  it('condicao NAO satisfeita: nada e despachado', async () => {
    const t = build({ value: 10 });
    const outcome = await t.service.run(TENANT, 'run-1');

    expect(outcome.status).toBe('skipped');
    expect(t.dispatch).not.toHaveBeenCalled();
    expect(t.markSkipped).toHaveBeenCalledWith(
      TENANT,
      'run-1',
      'condicao nao satisfeita',
      expect.objectContaining({ conditionMet: false }),
    );
  });

  it('🔴 sem dado na janela: skipped com motivo proprio (ausencia nao e zero)', async () => {
    const t = build({ value: null });
    const outcome = await t.service.run(TENANT, 'run-1');

    expect(outcome).toEqual({
      status: 'skipped',
      reason: 'sem dado na janela avaliada (ausencia nao e zero)',
    });
    expect(t.dispatch).not.toHaveBeenCalled();
  });

  describe('recuperacao (o processo caiu no meio)', () => {
    it('🔴 retoma do checkpoint sem RELER a metrica', async () => {
      const checkpoint: RunCheckpoint = {
        stage: 'evaluated',
        observedValue: 1500,
        conditionMet: true,
        window: {
          from: '2026-08-04T00:00:00.000Z',
          to: '2026-08-05T00:00:00.000Z',
        },
      };
      const t = build({ run: runRow({ checkpoint, attempts: 2 }) });

      const outcome = await t.service.run(TENANT, 'run-1');

      expect(t.value).not.toHaveBeenCalled(); // leitura nao repetida
      expect(t.dispatch).toHaveBeenCalledTimes(1);
      expect(outcome.status).toBe('succeeded');
    });

    it('🔴 checkpoint "acted": nao despacha a acao duas vezes', async () => {
      const checkpoint: RunCheckpoint = {
        stage: 'acted',
        observedValue: 1500,
        conditionMet: true,
        window: {
          from: '2026-08-04T00:00:00.000Z',
          to: '2026-08-05T00:00:00.000Z',
        },
      };
      const t = build({ run: runRow({ checkpoint, attempts: 2 }) });

      const outcome = await t.service.run(TENANT, 'run-1');

      expect(t.dispatch).not.toHaveBeenCalled();
      expect(outcome.status).toBe('succeeded');
      expect(t.markSucceeded).toHaveBeenCalled();
    });

    it('erro inesperado RELANCA (sem ACK => o bus redelivra)', async () => {
      const t = build({ metricError: new Error('conexao caiu') });
      await expect(t.service.run(TENANT, 'run-1')).rejects.toThrow(
        'conexao caiu',
      );
      expect(t.markFailed).toHaveBeenCalledWith(
        TENANT,
        'run-1',
        'falha inesperada na execucao da automacao',
        0,
      );
    });

    it('run que sumiu entre publicar e consumir: `gone`, sem erro', async () => {
      const t = build({ run: null });
      expect(await t.service.run(TENANT, 'run-1')).toEqual({ status: 'gone' });
    });
  });

  describe('guardrails', () => {
    it('kill switch ligado: nem le a metrica, nem despacha', async () => {
      const t = build({ stopped: true });
      const outcome = await t.service.run(TENANT, 'run-1');

      expect(outcome).toEqual({
        status: 'skipped',
        reason: 'parado pelo admin',
      });
      expect(t.value).not.toHaveBeenCalled();
      expect(t.dispatch).not.toHaveBeenCalled();
    });

    it('cost cap: falha com o motivo e NAO volta pelo redelivery', async () => {
      process.env.AUTOMATION_RUN_COST_CAP_USD = '0.01';
      const t = build({ sinkCost: 5 });

      // Nao relanca de proposito: repetir um run que estourou o teto so
      // estouraria de novo.
      const outcome = await t.service.run(TENANT, 'run-1');

      expect(outcome.status).toBe('failed');
      expect((outcome as { reason: string }).reason).toContain('cost_cap');
      expect(t.markFailed).toHaveBeenCalled();
    });

    it('timeout: corta a execucao em vez de segurar o worker', async () => {
      process.env.AUTOMATION_RUN_TIMEOUT_SECONDS = '0.05';
      const t = build({ sinkDelayMs: 200 });

      const outcome = await t.service.run(TENANT, 'run-1');

      expect(outcome.status).toBe('failed');
      expect((outcome as { reason: string }).reason).toContain('timeout');
    });

    it('corte de poison message por tentativas', async () => {
      process.env.AUTOMATION_MAX_RUN_ATTEMPTS = '2';
      const t = build({ run: runRow({ attempts: 3 }) });

      const outcome = await t.service.run(TENANT, 'run-1');

      expect(outcome.status).toBe('failed');
      expect((outcome as { reason: string }).reason).toMatch(/desistindo/);
      expect(t.value).not.toHaveBeenCalled();
    });

    it('🔒 spec invalida no snapshot: falha, nao executa', async () => {
      // Defesa em profundidade — a spec ja foi validada ao criar/ativar, mas
      // quem executa re-valida. Nao existe caminho de texto livre ate aqui.
      const t = build({
        run: runRow({
          spec: { trigger: { type: 'cron' } } as unknown as AutomationSpec,
        }),
      });

      await expect(t.service.run(TENANT, 'run-1')).rejects.toThrow();
      expect(t.dispatch).not.toHaveBeenCalled();
      expect(t.markFailed).toHaveBeenCalled();
    });
  });
});
