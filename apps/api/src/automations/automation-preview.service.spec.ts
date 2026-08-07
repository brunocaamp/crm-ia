import { BadRequestException } from '@nestjs/common';
import type { ActionPolicyService } from './action-policy.service';
import { AutomationPreviewService } from './automation-preview.service';
import type { AutomationKillSwitchService } from './kill-switch.service';
import type { MetricQueryService } from '../metrics/metric-query.service';
import type { ProjectScopeService } from '../metrics/project-scope.service';
import { resolveActionPolicy } from './runtime/action-policy';
import type { AutomationSpec } from './spec/automation-spec';

// Sandbox de automacoes (F3-T7) com fakes: aqui se prova a MECANICA (linha do
// tempo, memoizacao, degraus de HITL, ressalvas). A paridade com o executor
// real e a prova negativa de que nada acontece rodam no e2e, contra Postgres.

const NOW = new Date('2026-08-06T14:32:00Z');
const TENANT = 'tenant-A';

function spec(overrides: Partial<AutomationSpec> = {}): AutomationSpec {
  return {
    trigger: { type: 'cron', expression: '0 9 * * *' },
    source: 'meta_ads',
    metric: 'spend',
    condition: {
      operator: 'gt',
      threshold: 100,
      filters: { level: 'account' },
    },
    action: { type: 'notify' },
    channels: ['in_app'],
    scope: {},
    ...overrides,
  };
}

interface BuildOptions {
  /** Valor por dia (chave = data ISO do FIM da janela). `undefined` = sem dado. */
  values?: Record<string, number | null>;
  fallbackValue?: number | null;
  policy?: { level: string; minApproverRole?: string };
  killSwitch?: { stopped: boolean; reason: string | null };
  warnings?: string[];
}

function build(options: BuildOptions = {}) {
  const value = jest.fn(
    (_tenantId: string, request: { from: Date; to: Date; metric: string }) => {
      const key = request.to.toISOString();
      const found =
        options.values && key in options.values
          ? options.values[key]
          : options.fallbackValue !== undefined
            ? options.fallbackValue
            : 150;
      return Promise.resolve({
        metric: request.metric,
        from: request.from.toISOString(),
        to: request.to.toISOString(),
        value: found,
        components: { spend: found },
        sources: ['meta_ads'],
        warnings: options.warnings ?? [],
      });
    },
  );
  const resolveScope = jest.fn(() => Promise.resolve([]));

  const service = new AutomationPreviewService(
    { value } as unknown as MetricQueryService,
    { resolve: resolveScope } as unknown as ProjectScopeService,
    {
      resolve: jest.fn((_t: string, actionType: string) =>
        Promise.resolve(
          resolveActionPolicy(
            actionType as 'notify',
            options.policy
              ? {
                  level: options.policy.level,
                  minApproverRole: options.policy.minApproverRole ?? 'operator',
                }
              : null,
          ),
        ),
      ),
    } as unknown as ActionPolicyService,
    {
      stoppedFor: jest.fn(() =>
        Promise.resolve({
          stopped: options.killSwitch?.stopped ?? false,
          scope: null,
          reason: options.killSwitch?.reason ?? null,
        }),
      ),
    } as unknown as AutomationKillSwitchService,
  );

  return { service, value, resolveScope };
}

describe('AutomationPreviewService', () => {
  it('monta a linha do tempo de um cron diario sobre a janela pedida', async () => {
    const t = build({
      // Janela default de 1 dia, ancorada no disparo: o das 9h de 05/08 avalia
      // o dia 04 e a chave e o FIM daquela janela.
      values: {
        '2026-08-03T00:00:00.000Z': null,
        '2026-08-04T00:00:00.000Z': 40,
        '2026-08-05T00:00:00.000Z': 320,
      },
    });

    const preview = await t.service.preview(
      TENANT,
      { spec: spec(), days: 3 },
      NOW,
    );

    expect(preview.window).toEqual({
      from: '2026-08-03T00:00:00.000Z',
      to: '2026-08-06T00:00:00.000Z',
      days: 3,
    });
    expect(preview.timeline).toHaveLength(3);
    expect(
      preview.timeline.map((entry) => [
        entry.scheduledAt,
        entry.observedValue,
        entry.outcome,
      ]),
    ).toEqual([
      ['2026-08-03T09:00:00.000Z', null, 'skipped'],
      ['2026-08-04T09:00:00.000Z', 40, 'skipped'],
      ['2026-08-05T09:00:00.000Z', 320, 'would_act'],
    ]);
  });

  it('🔴 ausencia de dado NUNCA vira zero: motivo proprio, igual ao executor', async () => {
    const t = build({ fallbackValue: null });
    const preview = await t.service.preview(
      TENANT,
      { spec: spec(), days: 2 },
      NOW,
    );

    expect(preview.summary.actions).toBe(0);
    expect(preview.summary.skipped).toEqual({
      'sem dado na janela avaliada (ausencia nao e zero)': 2,
    });
    for (const entry of preview.timeline) {
      expect(entry.reason).toBe(
        'sem dado na janela avaliada (ausencia nao e zero)',
      );
      expect(entry.summary).toMatch(/sem dado na janela avaliada/);
    }
  });

  it('o resumo de cada disparo e o texto que a pessoa RECEBERIA', async () => {
    const t = build({ fallbackValue: 320 });
    const preview = await t.service.preview(
      TENANT,
      { spec: spec(), days: 1 },
      NOW,
    );
    expect(preview.timeline[0].summary).toBe(
      'Investimento (Meta Ads) ficou em 320 e passou de 100.',
    );
  });

  it('🔴 disparos na MESMA janela pagam UMA leitura (memoizacao)', async () => {
    // Cron de 6 em 6 horas: 4 disparos por dia, todos avaliando o MESMO dia
    // completo (a janela e truncada em meia-noite UTC). Sem memoizacao seriam
    // nove consultas.
    const t = build({ fallbackValue: 320 });
    const preview = await t.service.preview(
      TENANT,
      {
        spec: spec({ trigger: { type: 'cron', expression: '0 */6 * * *' } }),
        days: 2,
      },
      NOW,
    );

    // 2 dias x 4 disparos + o disparo da meia-noite que fecha a janela.
    expect(preview.timeline).toHaveLength(9);
    expect(t.value).toHaveBeenCalledTimes(3);
  });

  it('escopo de projeto e resolvido uma vez so', async () => {
    const t = build({ fallbackValue: 320 });
    await t.service.preview(
      TENANT,
      {
        spec: spec({
          scope: { projectId: '11111111-1111-4111-8111-111111111111' },
        }),
        days: 4,
      },
      NOW,
    );
    expect(t.resolveScope).toHaveBeenCalledTimes(1);
  });

  // --- Degraus de HITL: o preview diz o que ACONTECERIA com a acao ----------

  it('sem politica configurada, a acao ficaria ESPERANDO aprovacao', async () => {
    const t = build({ fallbackValue: 320 });
    const preview = await t.service.preview(
      TENANT,
      { spec: spec(), days: 2 },
      NOW,
    );

    expect(preview.policy.level).toBe('approve');
    expect(preview.summary.dispositions).toEqual({
      executed: 0,
      pending: 2,
      suggested: 0,
      unsupported: 0,
    });
    expect(preview.timeline[0].action).toEqual({
      type: 'notify',
      disposition: 'pending',
    });
  });

  it('com autonomia concedida, a acao teria EXECUTADO na hora', async () => {
    const t = build({ fallbackValue: 320, policy: { level: 'autonomous' } });
    const preview = await t.service.preview(
      TENANT,
      { spec: spec(), days: 2 },
      NOW,
    );
    expect(preview.summary.dispositions.executed).toBe(2);
  });

  it('no degrau de sugestao, nada executaria nem entraria em fila', async () => {
    const t = build({ fallbackValue: 320, policy: { level: 'suggest' } });
    const preview = await t.service.preview(
      TENANT,
      { spec: spec(), days: 2 },
      NOW,
    );
    expect(preview.summary.dispositions.suggested).toBe(2);
  });

  it('🔒 acao que o executor nao realiza aparece como `unsupported` (nao e recusada)', async () => {
    // Ativar uma automacao de webhook e recusado (F3-T6); pre-visualizar nao —
    // ver "dispararia 2x e a acao nunca executaria" e o diagnostico util.
    const t = build({
      fallbackValue: 320,
      policy: { level: 'autonomous', minApproverRole: 'manager' },
    });
    const preview = await t.service.preview(
      TENANT,
      {
        spec: spec({
          action: { type: 'webhook', url: 'https://exemplo.test/hook' },
        }),
        days: 2,
      },
      NOW,
    );

    expect(preview.summary.dispositions.unsupported).toBe(2);
    expect(preview.summary.dispositions.executed).toBe(0);
    // Risco alto continua clampado: nem no preview ele aparece como autonomo.
    expect(preview.policy.level).toBe('approve');
  });

  // --- Honestidade ---------------------------------------------------------

  it('🔴 kill switch ligado NAO filtra a linha do tempo, mas viaja na resposta', async () => {
    const t = build({
      fallbackValue: 320,
      killSwitch: { stopped: true, reason: 'incidente' },
    });
    const preview = await t.service.preview(
      TENANT,
      { spec: spec(), days: 3 },
      NOW,
    );

    // A pergunta e "o que esta regra faria com estes dados" — o switch e
    // estado operacional de agora, nao historia.
    expect(preview.timeline).toHaveLength(3);
    expect(preview.killSwitch).toEqual({ stopped: true, reason: 'incidente' });
    expect(preview.caveats.join(' ')).toMatch(/kill switch/i);
  });

  it('avisos da camada semantica sao repassados sem edicao e sem repetir', async () => {
    const t = build({
      fallbackValue: 320,
      warnings: ['spend somado sem conversao de moeda'],
    });
    const preview = await t.service.preview(
      TENANT,
      { spec: spec(), days: 4 },
      NOW,
    );
    expect(preview.warnings).toEqual(['spend somado sem conversao de moeda']);
  });

  it('custo estimado e zero e a ressalva diz por que', async () => {
    const t = build({ fallbackValue: 320 });
    const preview = await t.service.preview(
      TENANT,
      { spec: spec(), days: 2 },
      NOW,
    );

    expect(preview.summary.estimatedCostUsd).toBe(0);
    expect(preview.summary.costCapUsdPerRun).toBeGreaterThan(0);
    expect(preview.caveats.join(' ')).toMatch(/VOLUME de acoes/);
    expect(preview.caveats.join(' ')).toMatch(/Nada foi executado/);
  });

  it('gatilho por evento vira uma avaliacao, com a ressalva explicita', async () => {
    const t = build({ fallbackValue: 320 });
    const preview = await t.service.preview(
      TENANT,
      {
        spec: spec({
          trigger: { type: 'event', eventType: 'metrics.ingested' },
        }),
        days: 7,
      },
      NOW,
    );

    expect(preview.trigger.kind).toBe('event');
    expect(preview.timeline).toHaveLength(1);
    expect(preview.caveats.join(' ')).toMatch(/historico de eventos/);
  });

  it('cadencia acima do teto por hora do workspace vira ressalva', async () => {
    // Um cron de 1 minuto sao 60 execucoes/hora — abaixo do default de 120.
    // Com o teto apertado, a cadencia passa a ser um problema, e e melhor
    // descobrir agora do que pelo ledger, com execucoes virando `skipped`.
    process.env.AUTOMATION_MAX_RUNS_PER_TENANT_HOUR = '30';
    try {
      const t = build({ fallbackValue: 320 });
      const preview = await t.service.preview(
        TENANT,
        {
          spec: spec({ trigger: { type: 'cron', expression: '* * * * *' } }),
          days: 1,
        },
        NOW,
      );
      expect(preview.caveats.join(' ')).toMatch(/~60 execucoes por hora/);
      expect(preview.caveats.join(' ')).toMatch(/acima do teto de 30/);
    } finally {
      delete process.env.AUTOMATION_MAX_RUNS_PER_TENANT_HOUR;
    }
  });

  // --- Fronteira -----------------------------------------------------------

  it('spec invalida e recusada com a lista de erros (nao 500)', async () => {
    const t = build();
    await expect(
      t.service.preview(TENANT, { spec: { trigger: { type: 'cron' } } }, NOW),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(t.value).not.toHaveBeenCalled();
  });

  it('spec bem formada mas nao EXECUTAVEL falha antes de qualquer leitura', async () => {
    const t = build();
    // `cpa` exige action_type e level fixados (F2-T7) — a mesma checagem da
    // ativacao, com a mensagem que ensina a corrigir.
    const promise = t.service.preview(
      TENANT,
      {
        spec: spec({
          metric: 'cpa',
          condition: { operator: 'gt', threshold: 50 },
        }),
      },
      NOW,
    );
    await expect(promise).rejects.toBeInstanceOf(BadRequestException);
    expect(t.value).not.toHaveBeenCalled();
  });
});
