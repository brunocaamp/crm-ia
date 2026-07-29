import { NotFoundException } from '@nestjs/common';
import type { MetricQueryService } from '../metrics/metric-query.service';
import type { ProjectScopeService } from '../metrics/project-scope.service';
import { MetricQueryError } from '../metrics/query/metric-plan';
import type { DashboardCacheService } from './dashboard-cache.service';
import {
  DashboardQueryError,
  DashboardQueryService,
} from './dashboard-query.service';
import type { DashboardPanelDto } from './dto/dashboard-query.dto';

// Modulo puro de orquestracao (sem banco/Redis de verdade): os tres
// colaboradores sao mocks. O que este arquivo prova e a logica do LOTE —
// memoizacao de escopo, cache, isolamento de erro por painel — nao a
// semantica de metrica em si (isso e coberto pela F2-T7).

const TENANT = 'tenant-1';
const WINDOW = {
  from: new Date('2026-06-01T00:00:00.000Z'),
  to: new Date('2026-06-08T00:00:00.000Z'),
};

function panel(overrides: Partial<DashboardPanelDto>): DashboardPanelDto {
  return {
    id: 'p1',
    shape: 'value',
    metric: 'spend',
    ...WINDOW,
    ...overrides,
  };
}

// As mocks voltam como variaveis PROPRIAS (nao so dentro de `metrics`/`scopes`/
// `cache`): `expect(objeto.metodo)` dispara `@typescript-eslint/unbound-method`
// (o metodo perde o `this` quando referenciado assim). Manter a referencia num
// identificador evita o falso-positivo sem desligar a regra.
function buildService(overrides?: {
  value?: jest.Mock;
  timeseries?: jest.Mock;
  breakdown?: jest.Mock;
  compare?: jest.Mock;
  resolve?: jest.Mock;
  get?: jest.Mock;
  set?: jest.Mock;
}) {
  const valueMock =
    overrides?.value ?? jest.fn().mockResolvedValue({ value: 100 });
  const timeseriesMock =
    overrides?.timeseries ?? jest.fn().mockResolvedValue({ points: [] });
  const breakdownMock =
    overrides?.breakdown ?? jest.fn().mockResolvedValue({ rows: [] });
  const compareMock =
    overrides?.compare ?? jest.fn().mockResolvedValue({ delta: 0 });
  const resolveMock = overrides?.resolve ?? jest.fn().mockResolvedValue([]);
  const getMock = overrides?.get ?? jest.fn().mockResolvedValue(null);
  const setMock = overrides?.set ?? jest.fn().mockResolvedValue(undefined);

  const metrics = {
    value: valueMock,
    timeseries: timeseriesMock,
    breakdown: breakdownMock,
    compare: compareMock,
  } as unknown as MetricQueryService;

  const scopes = { resolve: resolveMock } as unknown as ProjectScopeService;

  const cache = {
    key: jest.fn(
      (tenantId: string, parts: unknown) =>
        `dash:cache:${tenantId}:${JSON.stringify(parts)}`,
    ),
    get: getMock,
    set: setMock,
  } as unknown as DashboardCacheService;

  const service = new DashboardQueryService(metrics, scopes, cache);
  return {
    service,
    valueMock,
    timeseriesMock,
    breakdownMock,
    compareMock,
    resolveMock,
    getMock,
    setMock,
  };
}

afterEach(() => {
  delete process.env.DASHBOARD_MAX_PANELS;
});

describe('escopo de projeto', () => {
  it('e resolvido UMA VEZ por projectId mesmo com varios paineis do mesmo projeto', async () => {
    const { service, resolveMock } = buildService();
    const panels = [
      panel({ id: 'a', metric: 'spend', projectId: 'proj-1' }),
      panel({ id: 'b', metric: 'clicks', projectId: 'proj-1' }),
      panel({ id: 'c', metric: 'reach', projectId: 'proj-2' }),
    ];

    await service.run(TENANT, panels);

    expect(resolveMock).toHaveBeenCalledTimes(2);
    expect(resolveMock).toHaveBeenCalledWith(TENANT, 'proj-1');
    expect(resolveMock).toHaveBeenCalledWith(TENANT, 'proj-2');
  });

  it('painel sem projectId nao chama ProjectScopeService (escopo = tenant inteiro)', async () => {
    const { service, resolveMock, valueMock } = buildService();
    await service.run(TENANT, [panel({ id: 'a' })]);

    expect(resolveMock).not.toHaveBeenCalled();
    expect(valueMock).toHaveBeenCalledWith(TENANT, expect.anything(), {});
  });
});

describe('cache', () => {
  it('cache-hit nao chama o servico de metricas', async () => {
    const cached = { value: 999 };
    const { service, valueMock, setMock } = buildService({
      get: jest.fn().mockResolvedValue(cached),
    });

    const [result] = await service.run(TENANT, [panel({ id: 'a' })]);

    expect(valueMock).not.toHaveBeenCalled();
    expect(setMock).not.toHaveBeenCalled();
    expect(result).toEqual({ id: 'a', ok: true, data: cached });
  });

  it('cache-miss chama o servico e grava o resultado', async () => {
    const { service, valueMock, setMock } = buildService();

    await service.run(TENANT, [panel({ id: 'a' })]);

    expect(valueMock).toHaveBeenCalledTimes(1);
    expect(setMock).toHaveBeenCalledTimes(1);
  });
});

describe('teto de paineis', () => {
  it('lote acima do teto lanca DashboardQueryError', async () => {
    process.env.DASHBOARD_MAX_PANELS = '1';
    const { service } = buildService();

    await expect(
      service.run(TENANT, [panel({ id: 'a' }), panel({ id: 'b' })]),
    ).rejects.toThrow(DashboardQueryError);
  });
});

describe('isolamento de erro por painel', () => {
  it('painel com MetricQueryError fica ok:false sem afetar os demais', async () => {
    const value = jest
      .fn()
      .mockRejectedValueOnce(new MetricQueryError('metrica desconhecida: x'))
      .mockResolvedValueOnce({ value: 42 });
    const { service } = buildService({ value });

    const results = await service.run(TENANT, [
      panel({ id: 'a', metric: 'inventada' }),
      panel({ id: 'b', metric: 'spend' }),
    ]);

    expect(results).toEqual([
      { id: 'a', ok: false, error: 'metrica desconhecida: x' },
      { id: 'b', ok: true, data: { value: 42 } },
    ]);
  });

  it('painel com NotFoundException (projeto cruzado) fica ok:false', async () => {
    const { service } = buildService({
      resolve: jest
        .fn()
        .mockRejectedValue(new NotFoundException('Projeto nao encontrado')),
    });

    const [result] = await service.run(TENANT, [
      panel({ id: 'a', projectId: 'proj-alheio' }),
    ]);

    expect(result).toEqual({
      id: 'a',
      ok: false,
      error: 'Projeto nao encontrado',
    });
  });

  it('erro inesperado NAO vira painel com erro — sobe de verdade', async () => {
    const { service } = buildService({
      value: jest.fn().mockRejectedValue(new Error('bug interno')),
    });

    await expect(service.run(TENANT, [panel({ id: 'a' })])).rejects.toThrow(
      'bug interno',
    );
  });

  it('breakdown sem "dimension" vira erro de painel, nao 500', async () => {
    const { service, breakdownMock } = buildService();

    const [result] = await service.run(TENANT, [
      panel({ id: 'a', shape: 'breakdown', dimension: undefined }),
    ]);

    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/dimension/);
    expect(breakdownMock).not.toHaveBeenCalled();
  });
});

describe('despacho por shape', () => {
  it('breakdown com dimension chama MetricQueryService.breakdown com breakdown=dimension', async () => {
    const { service, breakdownMock } = buildService();

    await service.run(TENANT, [
      panel({ id: 'a', shape: 'breakdown', dimension: 'campaign_id' }),
    ]);

    expect(breakdownMock).toHaveBeenCalledWith(
      TENANT,
      expect.objectContaining({ breakdown: 'campaign_id' }),
      {},
    );
  });

  it('compare repassa o "previous" do painel', async () => {
    const { service, compareMock } = buildService();
    const previous = {
      from: new Date('2026-05-01T00:00:00.000Z'),
      to: new Date('2026-05-08T00:00:00.000Z'),
    };

    await service.run(TENANT, [panel({ id: 'a', shape: 'compare', previous })]);

    expect(compareMock).toHaveBeenCalledWith(
      TENANT,
      expect.anything(),
      previous,
      {},
    );
  });
});
