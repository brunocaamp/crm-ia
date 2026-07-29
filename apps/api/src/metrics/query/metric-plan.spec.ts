import {
  MetricQueryError,
  planQuery,
  type MetricQueryRequest,
} from './metric-plan';

// Modulo puro: valida o pedido contra o registro antes de qualquer SQL. E aqui
// que "entrada de usuario" deixa de ser desconhecida — depois deste ponto,
// metrica e dimensao ja passaram pela allowlist.

const WINDOW = {
  from: new Date('2026-06-01T00:00:00.000Z'),
  to: new Date('2026-06-08T00:00:00.000Z'),
};

function ask(overrides: Partial<MetricQueryRequest>): MetricQueryRequest {
  return {
    metric: 'spend',
    ...WINDOW,
    filters: { level: 'campaign' },
    ...overrides,
  };
}

function componentFilters(plan: ReturnType<typeof planQuery>) {
  return Object.fromEntries(
    plan.components.map((component) => [
      component.measureId,
      component.filters,
    ]),
  );
}

describe('validacao do pedido', () => {
  it('metrica desconhecida vira erro de pedido, nao 500', () => {
    expect(() => planQuery(ask({ metric: 'inventada' }))).toThrow(
      MetricQueryError,
    );
  });

  it('janela invertida ou vazia e recusada', () => {
    expect(() => planQuery(ask({ to: WINDOW.from }))).toThrow('periodo');
    expect(() => planQuery(ask({ from: WINDOW.to, to: WINDOW.from }))).toThrow(
      'periodo',
    );
  });

  it('dimensao que nao existe na metrica e recusada com a lista valida', () => {
    expect(() =>
      planQuery(ask({ filters: { level: 'campaign', pais: 'BR' } })),
    ).toThrow(/dimensao invalida/);
  });

  it('filtro com valor vazio e recusado (viraria `@> {"level": ""}`)', () => {
    expect(() => planQuery(ask({ filters: { level: '  ' } }))).toThrow(/vazio/);
  });

  it('granularidade e balde saem de conjuntos fechados', () => {
    expect(planQuery(ask({})).granularity).toBe('day');
    expect(planQuery(ask({})).bucket).toBe('day');
    expect(() => planQuery(ask({ granularity: 'semana' as never }))).toThrow(
      /granularidade/,
    );
    expect(() => planQuery(ask({ bucket: 'quinzena' as never }))).toThrow(
      /balde/,
    );
  });

  it('limite e preso entre 1 e 200', () => {
    expect(planQuery(ask({ limit: 0, breakdown: 'campaign_id' })).limit).toBe(
      1,
    );
    expect(
      planQuery(ask({ limit: 5000, breakdown: 'campaign_id' })).limit,
    ).toBe(200);
  });
});

// 🔴 A protecao mais importante: sem fixar o nivel, `SUM(spend)` soma conta +
// campanha + adset da mesma janela — o mesmo dinheiro tres vezes.
describe('exigencia de `level` (contagem dupla)', () => {
  it('sem `level` o pedido e recusado, com o motivo', () => {
    expect(() => planQuery(ask({ filters: {} }))).toThrow(
      /exige level.*mais de uma vez/s,
    );
  });

  it('fixar `level` no filtro satisfaz', () => {
    expect(planQuery(ask({ filters: { level: 'campaign' } })).metric.id).toBe(
      'spend',
    );
  });

  // Quebrar por nivel tambem resolve: uma linha por nivel, nenhuma soma entre eles.
  it('quebrar POR `level` tambem satisfaz', () => {
    const plan = planQuery(ask({ filters: {}, breakdown: 'level' }));
    expect(plan.breakdown).toEqual({ kind: 'dimension', key: 'level' });
  });
});

// 🔴 O ponto que faz o CPL sair certo: o filtro vale POR COMPONENTE.
describe('filtro por componente', () => {
  it('cpa com action_type filtra as acoes e usa o investimento INTEIRO', () => {
    const plan = planQuery(
      ask({
        metric: 'cpa',
        filters: { level: 'campaign', action_type: 'lead' },
      }),
    );

    expect(componentFilters(plan)).toEqual({
      // `spend` nao carrega action_type: um WHERE global o eliminaria e o
      // numerador viraria nulo.
      spend: { level: 'campaign' },
      actions: { level: 'campaign', action_type: 'lead' },
    });
  });

  it('cpa sem action_type e recusado (somar tipos conta o mesmo lead 2x)', () => {
    expect(() =>
      planQuery(ask({ metric: 'cpa', filters: { level: 'campaign' } })),
    ).toThrow(/action_type/);
  });

  it('cpa NAO pode ser quebrado por action_type — nao ha como ratear o spend', () => {
    expect(() =>
      planQuery(
        ask({
          metric: 'cpa',
          filters: { level: 'campaign' },
          breakdown: 'action_type',
        }),
      ),
    ).toThrow(/em TODOS os componentes/);
  });

  it('mas `actions` sozinha pode ser quebrada por action_type', () => {
    const plan = planQuery(
      ask({
        metric: 'actions',
        filters: { level: 'campaign' },
        breakdown: 'action_type',
      }),
    );
    expect(plan.breakdown?.key).toBe('action_type');
  });
});

describe('componentes e apelidos', () => {
  it('ratio aponta numerador e denominador', () => {
    const plan = planQuery(ask({ metric: 'ctr' }));
    const byAlias = new Map(plan.components.map((c) => [c.alias, c.measureId]));

    expect(byAlias.get(plan.numeratorAlias)).toBe('clicks');
    expect(byAlias.get(plan.denominatorAlias as string)).toBe('impressions');
    expect(plan.scale).toBe(100);
  });

  it('medida simples nao tem denominador', () => {
    const plan = planQuery(ask({ metric: 'clicks' }));
    expect(plan.denominatorAlias).toBeNull();
    expect(plan.scale).toBe(1);
  });

  // A posicao media so faz sentido ponderada pelas impressoes DA MESMA linha —
  // por isso o peso entra como componente proprio.
  it('media ponderada carrega o peso como componente e aponta o apelido', () => {
    const plan = planQuery(
      ask({ metric: 'position', filters: { level: 'query' } }),
    );
    const position = plan.components.find((c) => c.measureId === 'position');

    expect(plan.components.map((c) => c.measureId)).toEqual([
      'position',
      'impressions',
    ]);
    expect(position?.weightAlias).toBe(
      plan.components.find((c) => c.measureId === 'impressions')?.alias,
    );
  });

  it('apelidos sao gerados por nos, nunca texto do usuario', () => {
    const plan = planQuery(ask({ metric: 'ctr' }));
    for (const component of plan.components) {
      expect(component.alias).toMatch(/^m\d+$/);
    }
  });
});

describe('quebra por coluna', () => {
  it('source e account_id sao colunas, nao chaves do jsonb', () => {
    expect(planQuery(ask({ breakdown: 'source' })).breakdown).toEqual({
      kind: 'column',
      key: 'source',
    });
    expect(planQuery(ask({ breakdown: 'account_id' })).breakdown).toEqual({
      kind: 'column',
      key: 'account_id',
    });
  });

  it('campaign_id e chave do jsonb', () => {
    expect(planQuery(ask({ breakdown: 'campaign_id' })).breakdown).toEqual({
      kind: 'dimension',
      key: 'campaign_id',
    });
  });
});

describe('avisos', () => {
  it('metrica sem fonte avisa que o valor sai nulo, nao zero', () => {
    const plan = planQuery(
      ask({
        metric: 'roas',
        filters: { level: 'campaign', action_type: 'purchase' },
      }),
    );
    expect(plan.warnings.join(' ')).toContain('nenhuma fonte ingerida');
  });

  it('metrica nao aditiva avisa que somar dias superestima', () => {
    const plan = planQuery(
      ask({ metric: 'reach', filters: { level: 'account' } }),
    );
    expect(plan.warnings.join(' ')).toContain('nao e aditiva');
  });

  it('fonte que nao emite a metrica e avisada', () => {
    const plan = planQuery(
      ask({ metric: 'spend', source: 'gsc', filters: { level: 'campaign' } }),
    );
    expect(plan.warnings.join(' ')).toContain('nao emite spend');
  });

  // 🔒 Projeto sem vinculo nao vira "sem escopo, entao tudo".
  it('projeto sem fonte vinculada avisa e mantem o escopo VAZIO', () => {
    const plan = planQuery(ask({}), { scope: [] });
    expect(plan.scope).toEqual([]);
    expect(plan.warnings.join(' ')).toContain('projeto sem fontes');
  });

  it('sem projeto o escopo e nulo (tenant inteiro), sem aviso de projeto', () => {
    const plan = planQuery(ask({}));
    expect(plan.scope).toBeNull();
    expect(plan.warnings.join(' ')).not.toContain('projeto sem fontes');
  });
});
