import {
  AutomationGuardrailError,
  RunBudget,
  automationLimits,
  withTimeout,
} from './guardrails';

describe('automationLimits', () => {
  const original = { ...process.env };
  afterEach(() => {
    process.env = { ...original };
  });

  it('tem defaults conservadores', () => {
    delete process.env.AUTOMATION_RUN_TIMEOUT_SECONDS;
    delete process.env.AUTOMATION_RUN_COST_CAP_USD;
    delete process.env.AUTOMATION_MAX_RUNS_PER_TENANT_HOUR;
    delete process.env.AUTOMATION_MAX_RUN_ATTEMPTS;
    expect(automationLimits()).toEqual({
      timeoutSeconds: 60,
      costCapUsd: 0.1,
      maxRunsPerTenantHour: 120,
      maxAttempts: 5,
    });
  });

  it('le a env em RUNTIME (nao em constante de build)', () => {
    process.env.AUTOMATION_RUN_COST_CAP_USD = '0.5';
    expect(automationLimits().costCapUsd).toBe(0.5);
  });

  it('ignora valor invalido/negativo e cai no default', () => {
    process.env.AUTOMATION_MAX_RUN_ATTEMPTS = '-3';
    expect(automationLimits().maxAttempts).toBe(5);
  });
});

describe('RunBudget', () => {
  it('acumula o gasto', () => {
    const budget = new RunBudget(0.1);
    budget.charge(0.03);
    budget.charge(0.02);
    expect(budget.spentUsd).toBeCloseTo(0.05);
    expect(budget.remainingUsd).toBeCloseTo(0.05);
  });

  it('fail-closed: lanca ANTES de deixar passar do teto (e nao gasta)', () => {
    const budget = new RunBudget(0.1);
    budget.charge(0.09);
    expect(() => budget.charge(0.02)).toThrow(AutomationGuardrailError);
    expect(budget.spentUsd).toBeCloseTo(0.09);
  });

  it('assertAffordable nao gasta nada', () => {
    const budget = new RunBudget(0.1);
    budget.assertAffordable(0.05);
    expect(budget.spentUsd).toBe(0);
  });

  it('carrega qual guardrail disparou', () => {
    const budget = new RunBudget(0.01);
    try {
      budget.charge(1);
      fail('deveria ter lancado');
    } catch (error) {
      expect((error as AutomationGuardrailError).guardrail).toBe('cost_cap');
    }
  });
});

describe('withTimeout', () => {
  it('devolve o resultado quando termina a tempo', async () => {
    await expect(withTimeout(Promise.resolve('ok'), 5)).resolves.toBe('ok');
  });

  it('dispara o guardrail de tempo em vez de esperar para sempre', async () => {
    const forever = new Promise<never>(() => {});
    await expect(withTimeout(forever, 0.02)).rejects.toMatchObject({
      name: 'AutomationGuardrailError',
      guardrail: 'timeout',
    });
  });
});
