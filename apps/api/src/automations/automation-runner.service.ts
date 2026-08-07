import { Inject, Injectable, Logger } from '@nestjs/common';
import { MetricQueryService } from '../metrics/metric-query.service';
import { ProjectScopeService } from '../metrics/project-scope.service';
import { MetricQueryError } from '../metrics/query/metric-plan';
import {
  AUTOMATION_ACTION_SINK,
  type AutomationActionSink,
} from './automation-action.sink';
import {
  AutomationRunsService,
  type AutomationRunRow,
  type RunCheckpoint,
} from './automation-runs.service';
import { AutomationKillSwitchService } from './kill-switch.service';
import {
  buildActionRequest,
  evaluateAutomation,
  skipReasonFor,
} from './runtime/evaluate-automation';
import {
  AutomationGuardrailError,
  RunBudget,
  automationLimits,
  withTimeout,
} from './runtime/guardrails';
import {
  AutomationSpecError,
  validateAutomationSpec,
} from './spec/automation-spec';

export type RunOutcome =
  | { status: 'succeeded'; conditionMet: boolean; observedValue: number | null }
  | { status: 'skipped'; reason: string }
  | { status: 'failed'; reason: string }
  | { status: 'gone' };

// 🔒 Erro nosso é seguro de expor; qualquer outra coisa vira mensagem genérica
// (o stack completo fica no log, não na coluna que a API devolve). Mesmo
// critério do `sanitizeReason` do EtlRunnerService.
function sanitizeReason(error: unknown): string {
  if (error instanceof AutomationGuardrailError) {
    return `guardrail ${error.guardrail}: ${error.message}`;
  }
  if (
    error instanceof MetricQueryError ||
    error instanceof AutomationSpecError
  ) {
    return error.message;
  }
  if (error instanceof Error && error.name === 'NotFoundException') {
    return error.message;
  }
  return 'falha inesperada na execucao da automacao';
}

// Executor de UMA execução de automação (F3-T5). Roda no worker, fora do
// request — regra inviolável nº1 do CLAUDE.md.
//
// 🔴 NUNCA executa linguagem natural: lê a `spec` gravada no run (snapshot do
// enfileiramento) e a RE-VALIDA antes de agir. Não existe caminho de `utterance`
// até aqui, e editar a automação no meio do voo não muda o que este run faz.
//
// 🔴 A métrica é lida IN-PROCESS pela camada semântica (F2-T7) — a mesma que a
// tool MCP da F2-T10 e a tela da F2-T9 usam. Ir por HTTP até o serviço de IA
// para consultar o nosso próprio Postgres seria dar a volta no mundo (mesmo
// argumento do executor de agentes da F1-T4, que chama o gateway in-process).
@Injectable()
export class AutomationRunnerService {
  private readonly logger = new Logger(AutomationRunnerService.name);

  constructor(
    private readonly runs: AutomationRunsService,
    private readonly metrics: MetricQueryService,
    private readonly scopes: ProjectScopeService,
    private readonly killSwitch: AutomationKillSwitchService,
    @Inject(AUTOMATION_ACTION_SINK) private readonly sink: AutomationActionSink,
  ) {}

  async run(tenantId: string, runId: string): Promise<RunOutcome> {
    const run = await this.runs.markRunning(tenantId, runId);
    if (!run) {
      // Removido entre publicar o evento e o worker pegar: nada a fazer.
      return { status: 'gone' };
    }

    const limits = automationLimits();

    // Corte de poison message: sem isto um run que falha sempre voltaria
    // eternamente pelo redelivery do bus e travaria o grupo.
    if (run.attempts > limits.maxAttempts) {
      const reason = `desistindo apos ${run.attempts - 1} tentativas`;
      await this.runs.markFailed(tenantId, runId, reason);
      this.logger.error(`run ${runId} (tenant ${tenantId}): ${reason}`);
      return { status: 'failed', reason };
    }

    // Kill switch é checado AQUI também (não só no enfileiramento): um run já
    // na fila precisa parar se alguém apertou o botão no meio do caminho.
    const kill = await this.killSwitch.stoppedFor(tenantId);
    if (kill.stopped) {
      const reason = kill.reason ?? 'kill switch ligado';
      await this.runs.markSkipped(tenantId, runId, reason);
      this.logger.warn(
        `run ${runId} (tenant ${tenantId}) bloqueado: ${reason}`,
      );
      return { status: 'skipped', reason };
    }

    const budget = new RunBudget(limits.costCapUsd);
    try {
      return await withTimeout(
        this.execute(tenantId, run, budget),
        limits.timeoutSeconds,
      );
    } catch (error) {
      const reason = sanitizeReason(error);
      await this.runs.markFailed(tenantId, runId, reason, budget.spentUsd);
      const kind = error instanceof Error ? error.name : typeof error;
      this.logger.warn(
        `run ${runId} (tenant ${tenantId}) falhou: ${reason} [${kind}]`,
      );

      // 🔴 Guardrail que dispara NÃO é erro de sistema (mesmo contrato da
      // F1-T4): a execução termina com motivo e NÃO volta pelo redelivery —
      // repetir um run que estourou o teto só estouraria de novo.
      if (error instanceof AutomationGuardrailError) {
        return { status: 'failed', reason };
      }
      // Falha de verdade: relança para o consumer não dar ACK e o bus
      // redelivrar. O checkpoint faz a retomada não repetir o que já foi feito.
      throw error;
    }
  }

  private async execute(
    tenantId: string,
    run: AutomationRunRow,
    budget: RunBudget,
  ): Promise<RunOutcome> {
    // Defesa em profundidade: a spec foi validada ao criar/ativar, mas quem
    // executa re-valida. Depois desta linha a spec é dado confiável.
    const spec = validateAutomationSpec(run.spec);
    const previous = (run.checkpoint ?? null) as RunCheckpoint | null;

    // --- Estágio 1: avaliar (pulado se já avaliado numa tentativa anterior)
    let checkpoint = previous;
    if (!checkpoint) {
      // Ancorado no horário AGENDADO, não em `now`: um run redelivrado horas
      // depois precisa avaliar a janela do disparo dele, não a de hoje.
      checkpoint = await evaluateAutomation(
        { metrics: this.metrics, scopes: this.scopes },
        tenantId,
        spec,
        run.scheduledAt,
      );
      await this.runs.saveCheckpoint(tenantId, run.id, checkpoint);
    } else {
      this.logger.log(
        `run ${run.id}: retomando do checkpoint "${checkpoint.stage}" (sem reler a metrica)`,
      );
    }

    const skipReason = skipReasonFor(checkpoint);
    if (skipReason !== null) {
      const reason = skipReason;
      await this.runs.markSkipped(tenantId, run.id, reason, {
        conditionMet: false,
        observedValue: checkpoint.observedValue,
        costUsd: budget.spentUsd,
      });
      return { status: 'skipped', reason };
    }

    // --- Estágio 2: agir (pulado se a tentativa anterior já despachou)
    if (checkpoint.stage !== 'acted') {
      const outcome = await this.sink.dispatch(
        buildActionRequest({
          tenantId,
          automationId: run.automationId,
          runId: run.id,
          spec,
          checkpoint,
        }),
        budget,
      );
      budget.charge(outcome.costUsd);
      // Marca ANTES de concluir: se o processo cair aqui, a retomada não
      // despacha a mesma ação duas vezes.
      checkpoint = { ...checkpoint, stage: 'acted' };
      await this.runs.saveCheckpoint(tenantId, run.id, checkpoint);
    }

    await this.runs.markSucceeded(tenantId, run.id, {
      conditionMet: true,
      observedValue: checkpoint.observedValue,
      costUsd: budget.spentUsd,
    });
    return {
      status: 'succeeded',
      conditionMet: true,
      observedValue: checkpoint.observedValue,
    };
  }
}
