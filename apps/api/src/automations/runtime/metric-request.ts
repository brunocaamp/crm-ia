import {
  planQuery,
  type MetricQueryRequest,
} from '../../metrics/query/metric-plan';
import type { AutomationSpec } from '../spec/automation-spec';

// Traducao spec -> pedido da camada semantica (F2-T7). PURO.
//
// 🔴 FONTE UNICA do pedido: a ativacao (dry-run) e a execucao chamam esta mesma
// funcao. Se cada uma montasse o seu, uma automacao poderia ser aceita na
// ativacao e falhar em toda execucao — que e exatamente o buraco que o dry-run
// veio fechar.

const DAY_MS = 24 * 60 * 60 * 1000;

// Janela default de avaliacao, em dias COMPLETOS. Lida em runtime (padrao
// DASHBOARD_MAX_PANELS/AUTOMATION_MAX_PER_TENANT).
export function defaultWindowDays(): number {
  const value = Number(process.env.AUTOMATION_DEFAULT_WINDOW_DAYS ?? '');
  return Number.isInteger(value) && value > 0 ? value : 1;
}

/**
 * Monta o pedido da camada semantica para a spec, ancorado em `now`.
 *
 * A janela termina na MEIA-NOITE UTC de hoje e recua `windowDays` — ou seja, so
 * dias COMPLETOS, nunca o dia em curso (mesma regra do `computeWindow` do ETL:
 * o dia de hoje ainda esta mudando, e comparar meio dia com um limiar diario
 * dispararia alarme por metade do numero).
 *
 * ⚠️ Os dias sao meia-noite UTC carimbada sobre o dia local da conta (F2-T3/T5/
 * T6) — a mesma ressalva que a camada semantica ja documenta.
 */
export function buildMetricRequest(
  spec: AutomationSpec,
  now: Date,
): MetricQueryRequest {
  const windowDays = spec.condition.windowDays ?? defaultWindowDays();
  const to = new Date(Math.floor(now.getTime() / DAY_MS) * DAY_MS);
  const from = new Date(to.getTime() - windowDays * DAY_MS);

  return {
    metric: spec.metric,
    from,
    to,
    // Fixada sempre: uma ingestao horaria futura da mesma conta somaria em cima
    // da diaria (regra da F2-T7).
    granularity: 'day',
    source: spec.source,
    accountId: spec.scope.accountId,
    filters: spec.condition.filters ?? {},
  };
}

/**
 * Dry-run do planejador: a spec e EXECUTAVEL?
 *
 * Lanca `MetricQueryError` com a mensagem da camada semantica (ex.: "cpa exige
 * action_type, level fixado no filtro ou usado como breakdown"). Chamada na
 * ativacao — sem isso, uma automacao de CPL fica `active` e falha em TODA
 * execucao, e o gestor so descobriria pelo ledger de runs.
 */
export function assertRunnable(spec: AutomationSpec, now = new Date()): void {
  planQuery(buildMetricRequest(spec, now), {});
}
