import type { TenantDbService } from '../db/tenant-db.service';
import {
  InvalidMetricPointError,
  MetricsSinkService,
} from './metrics-sink.service';

// Validacao do que entra na serie temporal. Conteudo de API externa e DADO NAO
// CONFIAVEL (CLAUDE.md): o limite mora no NUCLEO, entao todo adapter futuro
// herda a protecao sem reimplementar nada. Sem tocar o banco — o upsert
// rejeita ANTES de abrir transacao.
function build() {
  const withTenant = jest.fn(() => Promise.resolve());
  const tenantDb = { withTenant } as unknown as TenantDbService;
  return { sink: new MetricsSinkService(tenantDb), withTenant };
}

const TARGET = {
  source: 'fake',
  accountId: 'acc-1',
  granularity: 'day' as const,
};
const TS = new Date('2026-07-01T00:00:00Z');

describe('MetricsSinkService — validacao de ponto', () => {
  it('nome de metrica absurdo e rejeitado antes de tocar o banco', async () => {
    const { sink, withTenant } = build();

    await expect(
      sink.upsert('tenant-A', TARGET, [
        {
          metric: 'x'.repeat(129),
          value: 1,
          ts: TS,
          dimensions: {},
        },
      ]),
    ).rejects.toBeInstanceOf(InvalidMetricPointError);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('metrica vazia e rejeitada', async () => {
    const { sink } = build();
    await expect(
      sink.upsert('tenant-A', TARGET, [
        { metric: '', value: 1, ts: TS, dimensions: {} },
      ]),
    ).rejects.toThrow(/nome de metrica invalido/);
  });

  it('NaN/Infinity sao rejeitados (quebrariam agregacao depois)', async () => {
    const { sink } = build();
    for (const value of [NaN, Infinity]) {
      await expect(
        sink.upsert('tenant-A', TARGET, [
          { metric: 'impressions', value, ts: TS, dimensions: {} },
        ]),
      ).rejects.toThrow(/nao e finito/);
    }
  });

  it('dimensoes demais sao rejeitadas (protege o indice GIN)', async () => {
    const { sink } = build();
    const dimensions = Object.fromEntries(
      Array.from({ length: 21 }, (_, i) => [`k${i}`, 'v']),
    );

    await expect(
      sink.upsert('tenant-A', TARGET, [
        { metric: 'impressions', value: 1, ts: TS, dimensions },
      ]),
    ).rejects.toThrow(/dimensoes demais/);
  });

  it('valor de dimensao gigante e rejeitado', async () => {
    const { sink } = build();
    await expect(
      sink.upsert('tenant-A', TARGET, [
        {
          metric: 'impressions',
          value: 1,
          ts: TS,
          dimensions: { campaign_id: 'x'.repeat(257) },
        },
      ]),
    ).rejects.toThrow(/excede 256/);
  });

  it('ponto normal passa e chega ao banco', async () => {
    const { sink, withTenant } = build();

    await sink.upsert('tenant-A', TARGET, [
      {
        metric: 'impressions',
        value: 1520,
        ts: TS,
        dimensions: { campaign_id: 'c1' },
      },
    ]);

    expect(withTenant).toHaveBeenCalledTimes(1);
  });

  it('lista vazia nao abre transacao', async () => {
    const { sink, withTenant } = build();
    expect(await sink.upsert('tenant-A', TARGET, [])).toBe(0);
    expect(withTenant).not.toHaveBeenCalled();
  });
});
