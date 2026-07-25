import { Injectable } from '@nestjs/common';
import type {
  AdapterContext,
  MetricPointInput,
  SourceAdapter,
} from '../adapter.interface';

export const FAKE_SOURCE_ID = 'fake';

// Duas campanhas fixas: garante que a dimensao entra na chave de idempotencia
// (dois pontos da MESMA metrica no MESMO instante, separados so pela dimensao).
const CAMPAIGNS = ['camp-alpha', 'camp-beta'];
const METRICS = ['impressions', 'clicks', 'spend'];

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

// Valor DETERMINISTICO a partir de (campanha, metrica, instante): reprocessar a
// mesma janela produz exatamente os mesmos pontos, que e o que torna a
// idempotencia verificavel de ponta a ponta.
function deterministicValue(
  campaign: string,
  metric: string,
  ts: Date,
): number {
  const seed = `${campaign}:${metric}:${ts.toISOString()}`;
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) % 100_000;
  }
  return metric === 'spend' ? Number((hash / 100).toFixed(2)) : hash;
}

// Adapter de EXEMPLO do framework de ETL (F2-T2). Existe para provar o nucleo
// fim-a-fim sem depender de credencial ou rede — os adapters reais (Meta Ads,
// Google Ads, GSC, Insights) sao os cards seguintes.
//
// Repare no quanto ele NAO faz: nao conhece Postgres, nao trata 429, nao
// calcula hash de dimensao, nao sabe o que e um job. So gera pontos para a
// janela pedida.
@Injectable()
export class FakeSourceAdapter implements SourceAdapter {
  readonly id = FAKE_SOURCE_ID;
  readonly displayName = 'Fonte de exemplo (fake)';

  fetch(context: AdapterContext): Promise<MetricPointInput[]> {
    const { start, end, granularity } = context.window;
    const step = granularity === 'hour' ? HOUR_MS : DAY_MS;
    const points: MetricPointInput[] = [];

    for (let t = start.getTime(); t < end.getTime(); t += step) {
      const ts = new Date(t);
      for (const campaign of CAMPAIGNS) {
        for (const metric of METRICS) {
          points.push({
            metric,
            value: deterministicValue(campaign, metric, ts),
            ts,
            dimensions: { campaign_id: campaign, account: context.accountId },
          });
        }
      }
    }

    context.logger.log(
      `${this.id}: ${points.length} pontos gerados para ${context.accountId}`,
    );
    return Promise.resolve(points);
  }
}
