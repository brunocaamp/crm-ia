import {
  AutomationSpecError,
  validateAutomationSpec,
  validateCron,
} from './automation-spec';

// Validação da spec declarativa (F3-T3), o coração da tarefa: specs válidas
// passam, inválidas são rejeitadas com erro CLARO. Puro, sem banco (mesmo
// padrão do planQuery).

// Spec válida mínima: gasto do Meta acima de mil por semana, notifica por email.
function baseSpec(): Record<string, unknown> {
  return {
    trigger: { type: 'cron', expression: '0 9 * * 1' },
    source: 'meta_ads',
    metric: 'spend',
    condition: {
      operator: 'gt',
      threshold: 1000,
      filters: { level: 'campaign' },
    },
    action: { type: 'notify', message: 'Gasto alto' },
    channels: ['email'],
    scope: {},
  };
}

function errorsOf(input: unknown): string[] {
  try {
    validateAutomationSpec(input);
  } catch (error) {
    if (error instanceof AutomationSpecError) return error.errors;
    throw error;
  }
  return [];
}

describe('validateCron', () => {
  it.each([
    '0 9 * * 1',
    '*/5 * * * *',
    '0 0 1 1 *',
    '0 9 * * 1-5',
    '0 9,17 * * *',
    '0 0-6/2 * * *',
    '0 9 * * 7',
  ])('aceita cron válido: %s', (expr) => {
    expect(validateCron(expr)).toBe(true);
  });

  it.each([
    ['99 9 * * 1', 'minuto fora do limite'],
    ['* * * *', 'menos de 5 campos'],
    ['* * * * * *', 'mais de 5 campos'],
    ['5/2 * * * *', 'step sem range/estrela'],
    ['a b c d e', 'texto'],
    ['0 24 * * *', 'hora fora do limite'],
    ['0 9 0 * *', 'dia-do-mês 0'],
    ['0 9 * 13 *', 'mês 13'],
    ['', 'vazio'],
  ])('rejeita cron inválido: %s (%s)', (expr) => {
    expect(validateCron(expr)).toBe(false);
  });
});

describe('validateAutomationSpec', () => {
  it('aceita uma spec válida e devolve a estrutura tipada', () => {
    const spec = validateAutomationSpec(baseSpec());
    expect(spec.metric).toBe('spend');
    expect(spec.source).toBe('meta_ads');
    expect(spec.channels).toEqual(['email']);
    expect(spec.trigger).toEqual({ type: 'cron', expression: '0 9 * * 1' });
  });

  it('aceita gatilho de evento com eventType do allowlist', () => {
    const spec = validateAutomationSpec({
      ...baseSpec(),
      trigger: { type: 'event', eventType: 'metrics.ingested' },
    });
    expect(spec.trigger).toEqual({
      type: 'event',
      eventType: 'metrics.ingested',
    });
  });

  it('default de channels/scope quando ausentes (ação não-notify)', () => {
    const { channels, scope, ...rest } = baseSpec();
    void channels;
    void scope;
    const spec = validateAutomationSpec({
      ...rest,
      action: { type: 'webhook', url: 'https://hooks.example.com/x' },
    });
    expect(spec.channels).toEqual([]);
    expect(spec.scope).toEqual({});
  });

  describe('rejeita com erro claro', () => {
    it('métrica desconhecida', () => {
      expect(errorsOf({ ...baseSpec(), metric: 'nao_existe' })).toContainEqual(
        expect.stringContaining('métrica desconhecida'),
      );
    });

    it('fonte que não emite a métrica', () => {
      // position só existe no GSC; pedir com meta_ads é um erro comum.
      const errors = errorsOf({
        ...baseSpec(),
        metric: 'position',
        source: 'meta_ads',
        condition: { operator: 'lt', threshold: 3 },
      });
      expect(errors).toContainEqual(
        expect.stringContaining('não emite a métrica position'),
      );
    });

    it('dimensão de filtro fora do allowlist da métrica', () => {
      // `query` é dimensão do GSC, não do spend (pago).
      const errors = errorsOf({
        ...baseSpec(),
        condition: { operator: 'gt', threshold: 1, filters: { query: 'x' } },
      });
      expect(errors).toContainEqual(
        expect.stringContaining('dimensão de filtro inválida'),
      );
    });

    it('operador inválido', () => {
      const errors = errorsOf({
        ...baseSpec(),
        condition: { operator: 'between', threshold: 1 },
      });
      expect(errors).toContainEqual(expect.stringContaining('operator'));
    });

    it('threshold não numérico', () => {
      const errors = errorsOf({
        ...baseSpec(),
        condition: { operator: 'gt', threshold: 'muito' },
      });
      expect(errors).toContainEqual(expect.stringContaining('threshold'));
    });

    it('cron malformado', () => {
      const errors = errorsOf({
        ...baseSpec(),
        trigger: { type: 'cron', expression: '99 9 * * 1' },
      });
      expect(errors).toContainEqual(expect.stringContaining('cron'));
    });

    it('eventType fora do allowlist', () => {
      const errors = errorsOf({
        ...baseSpec(),
        trigger: { type: 'event', eventType: 'kanban.card.moved' },
      });
      expect(errors).toContainEqual(expect.stringContaining('eventType'));
    });

    it('canal inválido', () => {
      const errors = errorsOf({ ...baseSpec(), channels: ['sms'] });
      expect(errors).toContainEqual(expect.stringContaining('canal inválido'));
    });

    it('notify sem canal', () => {
      const errors = errorsOf({ ...baseSpec(), channels: [] });
      expect(errors).toContainEqual(
        expect.stringContaining('ao menos um canal'),
      );
    });

    it('webhook sem url http(s)', () => {
      const errors = errorsOf({
        ...baseSpec(),
        action: { type: 'webhook', url: 'ftp://x' },
        channels: [],
      });
      expect(errors).toContainEqual(expect.stringContaining('http(s)'));
    });

    it('acumula MÚLTIPLOS erros num só lançamento', () => {
      const errors = errorsOf({
        trigger: { type: 'cron', expression: 'nope' },
        source: 'meta_ads',
        metric: 'nao_existe',
        condition: { operator: 'x', threshold: 'y' },
        action: { type: 'foo' },
        channels: ['sms'],
        scope: {},
      });
      expect(errors.length).toBeGreaterThan(3);
    });

    it('a spec precisa ser um objeto', () => {
      expect(errorsOf('não sou objeto')).toEqual([
        expect.stringContaining('objeto JSON'),
      ]);
    });
  });
});
