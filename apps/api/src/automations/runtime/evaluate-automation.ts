import type { MetricQueryService } from '../../metrics/metric-query.service';
import type { ProjectScopeService } from '../../metrics/project-scope.service';
import type { AutomationActionRequest } from '../automation-action.sink';
import type { RunCheckpoint } from '../automation-runs.service';
import type { AutomationSpec } from '../spec/automation-spec';
import { describeAutomationOutcome } from '../spec/describe-automation';
import { evaluateCondition } from './condition';
import { buildMetricRequest } from './metric-request';

// Miolo da execução de uma automação, extraído do `AutomationRunnerService`
// (F3-T5) para ser COMPARTILHADO com o sandbox/preview (F3-T7).
//
// 🔴 É aqui que mora a paridade executor ⇄ sandbox. "O preview reproduz
// fielmente a lógica do executor" só é verificável se existir UMA função: dois
// trechos parecidos divergem no primeiro ajuste que alguém faz num lado só.
// O preview não reimplementa avaliação — ele chama isto.
//
// Sem NestJS de propósito: as dependências chegam por parâmetro estrutural, o
// que também torna o miolo testável sem subir o módulo.

export interface AutomationEvaluationDeps {
  metrics: Pick<MetricQueryService, 'value'>;
  scopes: Pick<ProjectScopeService, 'resolve'>;
}

/**
 * Avalia a automação para UM disparo: monta o pedido da camada semântica
 * ancorado no horário do disparo, resolve o escopo de projeto, lê a métrica
 * in-process (F2-T7) e compara com o limiar.
 *
 * O `scheduledAt` é o horário AGENDADO, não `now`: um run redelivrado horas
 * depois avalia a janela DELE — e é a mesma razão pela qual o preview consegue
 * reconstruir o passado passando o instante simulado.
 */
export async function evaluateAutomation(
  deps: AutomationEvaluationDeps,
  tenantId: string,
  spec: AutomationSpec,
  scheduledAt: Date,
): Promise<RunCheckpoint> {
  const request = buildMetricRequest(spec, scheduledAt);
  const options = spec.scope.projectId
    ? { scope: await deps.scopes.resolve(tenantId, spec.scope.projectId) }
    : {};

  const result = await deps.metrics.value(tenantId, request, options);
  const outcome = evaluateCondition(
    spec.condition.operator,
    result.value,
    spec.condition.threshold,
  );

  return {
    stage: 'evaluated',
    observedValue: result.value,
    conditionMet: outcome.met,
    window: { from: result.from, to: result.to },
    components: result.components,
    sources: result.sources,
    // Os avisos da camada semântica viajam junto (moeda somada sem conversão,
    // métrica não aditiva, projeto sem vínculo): são a camada de honestidade
    // do número e precisam chegar em quem for notificado.
    warnings: [...result.warnings],
  };
}

/**
 * Por que a execução NÃO agiu. `null` = a condição bateu (vai agir).
 *
 * Função em vez de ternário no runner porque o preview precisa mostrar o
 * MESMO texto, não um equivalente: "ausência não é zero" é a distinção que o
 * humano precisa ler para não confundir silêncio com número bom.
 */
export function skipReasonFor(checkpoint: RunCheckpoint): string | null {
  if (checkpoint.conditionMet === true) {
    return null;
  }
  return checkpoint.stage === 'evaluated' && checkpoint.observedValue === null
    ? 'sem dado na janela avaliada (ausencia nao e zero)'
    : 'condicao nao satisfeita';
}

/**
 * Monta o pedido que vai ao sink de ações.
 *
 * O preview passa este MESMO objeto ao recorder: o texto que o humano veria na
 * notificação é literalmente o que o dry-run exibe, não uma prévia parecida.
 */
export function buildActionRequest(input: {
  tenantId: string;
  automationId: string;
  runId: string;
  spec: AutomationSpec;
  checkpoint: RunCheckpoint;
}): AutomationActionRequest {
  return {
    tenantId: input.tenantId,
    automationId: input.automationId,
    runId: input.runId,
    spec: input.spec,
    observedValue: input.checkpoint.observedValue,
    window: input.checkpoint.window,
    summary: describeAutomationOutcome(
      input.spec,
      input.checkpoint.observedValue,
    ),
  };
}
