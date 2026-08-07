import {
  BadRequestException,
  Injectable,
  Logger,
  RequestTimeoutException,
} from '@nestjs/common';
import { MetricQueryService } from '../metrics/metric-query.service';
import { ProjectScopeService } from '../metrics/project-scope.service';
import { MetricQueryError } from '../metrics/query/metric-plan';
import { ActionPolicyService } from './action-policy.service';
import type {
  AutomationActionRequest,
  AutomationActionSink,
} from './automation-action.sink';
import { AutomationKillSwitchService } from './kill-switch.service';
import { PreviewActionSink } from './preview-action.sink';
import {
  planAction,
  type ActionDisposition,
  type ResolvedActionPolicy,
} from './runtime/action-policy';
import {
  buildActionRequest,
  evaluateAutomation,
  skipReasonFor,
  type AutomationEvaluationDeps,
} from './runtime/evaluate-automation';
import {
  AutomationGuardrailError,
  RunBudget,
  automationLimits,
  withTimeout,
} from './runtime/guardrails';
import { assertRunnable } from './runtime/metric-request';
import {
  defaultPreviewDays,
  previewLimits,
  previewWindow,
  simulateTriggers,
  type SimulatedTriggers,
} from './runtime/preview-timeline';
import type {
  AutomationActionType,
  AutomationSpec,
} from './spec/automation-spec';
import { validateSpecOrBadRequest } from './spec/validate-http';

export type PreviewOutcome = 'would_act' | 'skipped';

export interface PreviewTriggerResult {
  scheduledAt: string;
  window: { from: string; to: string };
  observedValue: number | null;
  conditionMet: boolean;
  outcome: PreviewOutcome;
  /** Por que não agiu. `null` quando agiria. Mesmo texto do executor real. */
  reason: string | null;
  /** O texto que a pessoa receberia — o mesmo objeto que iria ao sink real. */
  summary: string;
  action: {
    type: AutomationActionType;
    disposition: ActionDisposition;
  } | null;
}

export interface AutomationPreview {
  window: { from: string; to: string; days: number };
  trigger: {
    kind: 'cron' | 'event';
    expression: string | null;
    timezone: string | null;
    eventType: string | null;
    simulated: number;
    total: number | null;
    truncated: boolean;
  };
  timeline: PreviewTriggerResult[];
  summary: {
    triggers: number;
    conditionMet: number;
    actions: number;
    dispositions: Record<ActionDisposition, number>;
    skipped: Record<string, number>;
    estimatedCostUsd: number;
    costCapUsdPerRun: number;
  };
  /** O degrau de HITL vigente HOJE para a ação desta spec. */
  policy: ResolvedActionPolicy;
  killSwitch: { stopped: boolean; reason: string | null };
  warnings: string[];
  caveats: string[];
}

export interface PreviewInput {
  spec: unknown;
  days?: number;
  automationId?: string;
}

function previewTimeoutSeconds(): number {
  const value = Number(process.env.AUTOMATION_PREVIEW_TIMEOUT_SECONDS ?? '');
  return Number.isFinite(value) && value > 0 ? value : 20;
}

// Ritmo máximo observado na simulação (disparos por hora), pelo MENOR intervalo
// entre disparos consecutivos. `null` com menos de dois disparos.
function firesPerHour(at: readonly Date[]): number | null {
  if (at.length < 2) return null;
  let smallest = Number.POSITIVE_INFINITY;
  for (let i = 1; i < at.length; i += 1) {
    smallest = Math.min(smallest, at[i].getTime() - at[i - 1].getTime());
  }
  return smallest > 0 ? Math.round(3_600_000 / smallest) : null;
}

/**
 * Sandbox de automações (F3-T7): o que a automação TERIA feito numa janela
 * histórica, com os dados que a Fase 2 já ingeriu.
 *
 * 🔒 NADA é executado e NADA é gravado. A garantia é a lista de dependências
 * deste construtor: só leitura. Não há `EVENT_BUS`, `AutomationRunsService`,
 * `AutomationActionsService`, `NotificationsService`, `EMAIL_SENDER` nem
 * `CardsService` aqui — o preview não tem como produzir efeito colateral, e não
 * grava sequer o próprio histórico. O sink é um `PreviewActionSink` criado por
 * request (nunca o singleton do token `AUTOMATION_ACTION_SINK`).
 *
 * 🔴 A fidelidade vem de compartilhar código, não de imitá-lo: cada disparo
 * simulado passa por `evaluateAutomation`/`skipReasonFor`/`buildActionRequest`
 * — as mesmas funções que o `AutomationRunnerService` usa — e o degrau de HITL
 * sai do mesmo `planAction` que o executor de ações consulta.
 */
@Injectable()
export class AutomationPreviewService {
  private readonly logger = new Logger(AutomationPreviewService.name);

  constructor(
    private readonly metrics: MetricQueryService,
    private readonly scopes: ProjectScopeService,
    private readonly policies: ActionPolicyService,
    private readonly killSwitch: AutomationKillSwitchService,
  ) {}

  async preview(
    tenantId: string,
    input: PreviewInput,
    now: Date = new Date(),
  ): Promise<AutomationPreview> {
    // A spec é entrada não-confiável (vem do corpo, e antes disso de um LLM):
    // valida com o MESMO validador que o create usa, e recusa com a mesma
    // lista de erros. Depois desta linha a spec é dado confiável.
    const spec = validateSpecOrBadRequest(input.spec);
    try {
      return await withTimeout(
        this.simulate(tenantId, spec, input, now),
        previewTimeoutSeconds(),
      );
    } catch (error) {
      if (error instanceof AutomationGuardrailError) {
        this.logger.warn(
          `preview (tenant ${tenantId}) parou: ${error.message}`,
        );
        throw new RequestTimeoutException(
          'a pre-visualizacao passou do tempo limite; tente uma janela menor',
        );
      }
      throw error;
    }
  }

  private async simulate(
    tenantId: string,
    spec: AutomationSpec,
    input: PreviewInput,
    now: Date,
  ): Promise<AutomationPreview> {
    // A spec é EXECUTÁVEL? Mesmo dry-run do planejador que a ativação faz
    // (F3-T5) — falhar aqui, antes de qualquer leitura, devolve a mensagem que
    // ensina a corrigir ("cpa exige action_type e level fixados") em vez de um
    // 500 vindo do meio do laço.
    //
    // ⚠️ Diferença deliberada em relação à ativação: uma ação que o executor
    // não realiza (hoje `webhook`) NÃO é recusada aqui. Ativação é portão;
    // preview é diagnóstico, e "dispararia 4x e a ação nunca executaria" é
    // exatamente o que a pessoa precisa ver antes de tentar ativar.
    this.assertPlannable(spec);

    const limits = automationLimits();
    const window = previewWindow(input.days ?? defaultPreviewDays(), now);
    const triggers = simulateTriggers(
      spec,
      window,
      previewLimits().maxTriggers,
    );

    const [policy, kill] = await Promise.all([
      this.policies.resolve(tenantId, spec.action.type),
      this.killSwitch.stoppedFor(tenantId),
    ]);
    const plan = planAction(policy);

    // 🔒 Um recorder por preview. Compartilhar a instância entre requests
    // misturaria o resultado de dois tenants simulando ao mesmo tempo.
    // O despacho é feito pelo TIPO da interface: o caminho de código é o mesmo
    // que o executor real percorre, só a implementação por trás é inócua.
    const recorder = new PreviewActionSink();
    const sink: AutomationActionSink = recorder;
    const deps = this.memoizedDeps();

    const timeline: PreviewTriggerResult[] = [];
    const warnings = new Set<string>();
    const skipped: Record<string, number> = {};
    const dispositions: Record<ActionDisposition, number> = {
      executed: 0,
      pending: 0,
      suggested: 0,
      unsupported: 0,
    };
    let estimatedCostUsd = 0;

    for (const scheduledAt of triggers.at) {
      const checkpoint = await evaluateAutomation(
        deps,
        tenantId,
        spec,
        scheduledAt,
      );
      for (const warning of checkpoint.warnings ?? []) {
        warnings.add(warning);
      }
      const reason = skipReasonFor(checkpoint);

      // 🔴 O pedido é montado pela MESMA função do executor: o texto exibido é
      // literalmente o que iria para a notificação, não uma prévia parecida.
      // Montar sempre (é puro) e DESPACHAR só quando a condição bate mantém a
      // decisão de agir num lugar só.
      const request: AutomationActionRequest = buildActionRequest({
        tenantId,
        automationId: input.automationId ?? 'preview',
        runId: `preview:${scheduledAt.toISOString()}`,
        spec,
        checkpoint,
      });

      if (reason === null) {
        const budget = new RunBudget(limits.costCapUsd);
        const outcome = await sink.dispatch(request, budget);
        budget.charge(outcome.costUsd);
        estimatedCostUsd += budget.spentUsd;
        dispositions[plan.disposition] += 1;
      } else {
        skipped[reason] = (skipped[reason] ?? 0) + 1;
      }

      timeline.push({
        scheduledAt: scheduledAt.toISOString(),
        window: checkpoint.window,
        observedValue: checkpoint.observedValue,
        conditionMet: checkpoint.conditionMet === true,
        outcome: reason === null ? 'would_act' : 'skipped',
        reason,
        summary: request.summary,
        action:
          reason === null
            ? { type: spec.action.type, disposition: plan.disposition }
            : null,
      });
    }

    const actions = recorder.recorded.length;
    return {
      window: {
        from: window.from.toISOString(),
        to: window.to.toISOString(),
        days: window.days,
      },
      trigger: {
        kind: spec.trigger.type,
        expression:
          spec.trigger.type === 'cron' ? spec.trigger.expression : null,
        timezone:
          spec.trigger.type === 'cron'
            ? (spec.trigger.timezone ?? 'UTC')
            : null,
        eventType:
          spec.trigger.type === 'event' ? spec.trigger.eventType : null,
        simulated: triggers.at.length,
        total: triggers.total,
        truncated: triggers.truncated,
      },
      timeline,
      summary: {
        triggers: triggers.at.length,
        conditionMet: actions,
        actions,
        dispositions,
        skipped,
        estimatedCostUsd,
        costCapUsdPerRun: limits.costCapUsd,
      },
      policy,
      killSwitch: { stopped: kill.stopped, reason: kill.reason ?? null },
      warnings: [...warnings],
      caveats: this.caveats(spec, triggers, kill.stopped, limits),
    };
  }

  private assertPlannable(spec: AutomationSpec): void {
    try {
      assertRunnable(spec);
    } catch (error) {
      if (error instanceof MetricQueryError) {
        throw new BadRequestException({
          message: 'spec de automacao nao e executavel',
          errors: [error.message],
        });
      }
      throw error;
    }
  }

  /**
   * As dependências de leitura com memória por janela.
   *
   * Um cron de 15 minutos com janela de 1 dia avalia a MESMA janela o dia
   * inteiro (`buildMetricRequest` trunca em meia-noite UTC): deduplicar não
   * muda número nenhum e derruba centenas de consultas. O escopo de projeto é
   * constante no preview inteiro, então também vale uma resolução só.
   *
   * A memória fica AQUI, num embrulho das deps — `evaluateAutomation`
   * permanece exatamente a função que o executor real chama.
   */
  private memoizedDeps(): AutomationEvaluationDeps {
    const values = new Map<string, ReturnType<MetricQueryService['value']>>();
    const scopes = new Map<
      string,
      ReturnType<ProjectScopeService['resolve']>
    >();

    return {
      metrics: {
        value: (tenantId, request, options) => {
          const key = JSON.stringify([tenantId, request]);
          let pending = values.get(key);
          if (!pending) {
            pending = this.metrics.value(tenantId, request, options);
            values.set(key, pending);
          }
          return pending;
        },
      },
      scopes: {
        resolve: (tenantId, projectId) => {
          const key = `${tenantId}:${projectId}`;
          let pending = scopes.get(key);
          if (!pending) {
            pending = this.scopes.resolve(tenantId, projectId);
            scopes.set(key, pending);
          }
          return pending;
        },
      },
    };
  }

  // Ressalvas HONESTAS que viajam com o resultado. Sem elas o preview passa a
  // impressão de ser uma simulação perfeita do passado, e não é.
  private caveats(
    spec: AutomationSpec,
    triggers: SimulatedTriggers,
    killStopped: boolean,
    limits: { costCapUsd: number; maxRunsPerTenantHour: number },
  ): string[] {
    const truncated = triggers.truncated;
    const caveats = [
      'Nada foi executado: nenhuma notificacao, e-mail ou tarefa saiu desta pre-visualizacao.',
      'Os numeros sao os dados COMO ESTAO HOJE, nao como estavam no instante do disparo. Fonte que revisa numero recente ou chega com atraso (Search Console, Meta) pode divergir do que teria acontecido ao vivo.',
      `Custo estimado conta so o que as acoes consumiriam de provedor pago; avisar e criar tarefa nao consomem, entao o numero util aqui e o VOLUME de acoes (teto de $${limits.costCapUsd} por execucao).`,
    ];
    if (spec.trigger.type === 'event') {
      caveats.push(
        'Gatilho por evento: nao guardamos historico de eventos, entao a linha do tempo traz UMA avaliacao sobre a janela pedida. Quantas vezes dispararia de verdade depende de quantas vezes a ingestao rodou.',
      );
    }
    if (truncated) {
      caveats.push(
        'A cadencia do agendamento produz mais disparos do que o teto da pre-visualizacao: a linha do tempo mostra os mais recentes.',
      );
    }
    if (killStopped) {
      caveats.push(
        'O kill switch deste workspace esta LIGADO: hoje nenhuma automacao executaria, mesmo ativada.',
      );
    }
    // O teto por hora é do tenant INTEIRO, então esta automação sozinha
    // passando dele é sinal de cadência mal escolhida — melhor descobrir agora
    // do que pelo ledger, com as execuções virando `skipped`.
    const perHour = firesPerHour(triggers.at);
    if (perHour !== null && perHour > limits.maxRunsPerTenantHour) {
      caveats.push(
        `Nesta cadencia a automacao sozinha faria ~${perHour} execucoes por hora, acima do teto de ${limits.maxRunsPerTenantHour} do workspace: parte delas seria recusada.`,
      );
    }
    return caveats;
  }
}
