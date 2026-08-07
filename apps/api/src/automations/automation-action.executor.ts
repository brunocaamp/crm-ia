import {
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
} from '@nestjs/common';
import { Role, roleSatisfies } from '../authz/role';
import { NotificationsService } from '../notifications/notifications.service';
import { ActionPolicyService } from './action-policy.service';
import {
  ActionExecutionError,
  type ActionContext,
  type ActionHandler,
} from './actions/action-handler';
import { CreateTaskActionHandler } from './actions/create-task.handler';
import { NotifyActionHandler } from './actions/notify.handler';
import {
  AutomationActionsService,
  type AutomationActionRow,
} from './automation-actions.service';
import { AutomationLookupService } from './automation-lookup.service';
import { AutomationRecipientsService } from './automation-recipients.service';
import {
  AutomationRunsService,
  type RunCheckpoint,
} from './automation-runs.service';
import {
  isApprovable,
  isSupportedAction,
  resolveActionPolicy,
  type ResolvedActionPolicy,
} from './runtime/action-policy';
import {
  validateAutomationSpec,
  type AutomationActionType,
  type AutomationSpec,
} from './spec/automation-spec';
import { describeAutomationOutcome } from './spec/describe-automation';

export const APPROVAL_NOTIFICATION_KIND = 'automation.approval';
export const SUGGESTION_NOTIFICATION_KIND = 'automation.suggestion';

// O payload é `jsonb` (logo `unknown` do lado do TS): campo de texto sai por
// aqui em vez de `String(...)`, que aceitaria um objeto e viraria
// "[object Object]" na notificação.
function text(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

// A coluna `action_type` é texto: o ledger guarda o que a spec pediu, inclusive
// um tipo que o executor não conhece. `resolveActionPolicy` já trata tipo
// desconhecido como risco ALTO (e portanto nunca autônomo), então a conversão é
// segura — e fica num lugar só, com o porquê, em vez de espalhada em casts.
function frozenPolicy(action: AutomationActionRow): ResolvedActionPolicy {
  return resolveActionPolicy(action.actionType as AutomationActionType, {
    level: action.hitlLevel,
    minApproverRole: action.minApproverRole,
  });
}

// 🔒 Erro nosso é seguro de expor; o resto vira mensagem genérica (mesmo
// critério do EtlRunnerService/AutomationRunnerService).
function sanitize(error: unknown): string {
  if (error instanceof ActionExecutionError) {
    return error.message;
  }
  if (error instanceof Error && error.name === 'NotFoundException') {
    return error.message;
  }
  return 'falha inesperada ao executar a acao';
}

/**
 * 🔒 O portão de efeito colateral das automações (F3-T6).
 *
 * A F3-T5 publica `automation.action.requested` e para; é aqui que se decide se
 * aquilo VIRA algo no mundo. Três caminhos, e a política escolhe:
 *
 *   suggest    → registra + avisa. NUNCA executa (aprovar devolve 409).
 *   approve    → fica `pending` e avisa quem pode aprovar. Só o clique executa.
 *   autonomous → executa na hora, sob a assinatura de quem criou a automação.
 *
 * Toda ação — executada, pendente, sugerida, rejeitada, falha ou de tipo não
 * suportado — vira uma linha em `automation_actions`. Não existe caminho que
 * produza efeito sem deixar registro, e não existe execução sem `actor_user_id`.
 */
@Injectable()
export class AutomationActionExecutor {
  private readonly logger = new Logger(AutomationActionExecutor.name);
  private readonly handlers = new Map<string, ActionHandler>();

  constructor(
    private readonly runs: AutomationRunsService,
    private readonly lookup: AutomationLookupService,
    private readonly actions: AutomationActionsService,
    private readonly policies: ActionPolicyService,
    private readonly notifications: NotificationsService,
    private readonly recipients: AutomationRecipientsService,
    notify: NotifyActionHandler,
    createTask: CreateTaskActionHandler,
  ) {
    for (const handler of [notify, createTask]) {
      this.handlers.set(handler.actionType, handler);
    }
  }

  /** Consome um pedido de ação de uma execução. Idempotente por `runId`. */
  async handleRequest(
    tenantId: string,
    runId: string,
  ): Promise<AutomationActionRow> {
    const run = await this.runs.findOne(tenantId, runId);
    const automation = await this.lookup.find(tenantId, run.automationId);
    // A spec do run já é snapshot validado (F3-T5); re-validar aqui é a mesma
    // defesa em profundidade — nada executa a partir de estrutura não checada.
    const spec = validateAutomationSpec(run.spec);
    const policy = await this.policies.resolve(tenantId, spec.action.type);

    const payload = this.buildPayload(
      spec,
      run,
      automation?.name ?? null,
      automation?.createdBy ?? null,
    );
    const supported = isSupportedAction(spec.action.type);
    const status = !supported
      ? 'unsupported'
      : policy.level === 'autonomous'
        ? 'pending' // vira `executed` logo abaixo; nasce pendente para nunca haver linha "executando" sem registro
        : policy.level === 'suggest'
          ? 'suggested'
          : 'pending';

    const { action, created } = await this.actions.record(tenantId, {
      automationId: run.automationId,
      runId,
      actionType: spec.action.type,
      risk: policy.risk,
      hitlLevel: policy.level,
      minApproverRole: policy.minApproverRole,
      status,
      payload,
      actorUserId: automation?.createdBy ?? null,
    });
    if (!created) {
      // Redelivery do mesmo pedido: a ação já foi processada. Não repete efeito.
      //
      // 🔴 Exceção — RETOMADA: uma ação autônoma que caiu entre registrar e
      // executar ficaria presa em `pending` para sempre (o clique manual devolve
      // 409, porque o degrau congelado é `autonomous`, não `approve`). Só nesse
      // caso o redelivery retoma; o `claimExecution` dentro de `execute` é quem
      // garante que a retomada não vira uma segunda entrega. Mesmo espírito do
      // checkpoint do run (F3-T5): retomar, não recomeçar.
      // O degrau lido do banco passa pelo MESMO clamp da escrita: uma linha
      // adulterada para `autonomous` num tipo de risco alto é rebaixada e não
      // é retomada (invariante 2 do card).
      if (
        supported &&
        action.status === 'pending' &&
        frozenPolicy(action).level === 'autonomous'
      ) {
        this.logger.warn(
          `retomando acao autonoma interrompida (run ${runId}, acao ${action.id})`,
        );
        return this.execute(tenantId, action, spec, action.actorUserId);
      }
      this.logger.log(`acao do run ${runId} ja registrada (${action.status})`);
      return action;
    }

    if (!supported) {
      this.logger.warn(
        `acao ${spec.action.type} nao e suportada pelo executor (run ${runId})`,
      );
      return this.actions.markUnsupported(
        tenantId,
        action.id,
        `tipo de acao nao suportado: ${spec.action.type}`,
      );
    }

    if (policy.level === 'autonomous') {
      // Autonomia foi concedida pelo tenant para esta ação de baixo risco; o
      // dono da regra assina a execução.
      return this.execute(
        tenantId,
        action,
        spec,
        automation?.createdBy ?? null,
      );
    }

    await this.announcePending(
      tenantId,
      action,
      policy,
      automation?.createdBy ?? null,
    );
    return action;
  }

  /**
   * Aprovação de 1 clique. 🔒 Quatro barreiras antes de qualquer efeito:
   * a ação existe no tenant (RLS), está `pending`, o degrau era mesmo
   * `approve`, e o papel do humano alcança o exigido.
   */
  async approve(
    tenantId: string,
    actionId: string,
    approver: { userId: string; role: Role },
  ): Promise<AutomationActionRow> {
    const action = await this.assertDecidable(tenantId, actionId, approver);
    const spec = validateAutomationSpec(
      (await this.runs.findOne(tenantId, action.runId)).spec,
    );
    // Grava a decisão ANTES de executar: se a execução falhar, continua
    // registrado quem autorizou. 🔒 E a gravação é um claim atômico — o
    // `assertDecidable` acima valida papel e degrau, mas quem serializa dois
    // cliques simultâneos é este UPDATE condicional.
    const claimed = await this.actions.claimForApproval(
      tenantId,
      actionId,
      approver.userId,
    );
    if (!claimed) {
      throw new ConflictException('acao ja decidida por outro aprovador');
    }
    return this.execute(tenantId, claimed, spec, approver.userId);
  }

  async reject(
    tenantId: string,
    actionId: string,
    approver: { userId: string; role: Role },
    reason?: string,
  ): Promise<AutomationActionRow> {
    const action = await this.assertDecidable(tenantId, actionId, approver);
    const rejected = await this.actions.claimRejection(
      tenantId,
      action.id,
      approver.userId,
      reason ?? null,
    );
    if (!rejected) {
      throw new ConflictException('acao ja decidida por outro aprovador');
    }
    return rejected;
  }

  private async assertDecidable(
    tenantId: string,
    actionId: string,
    approver: { userId: string; role: Role },
  ): Promise<AutomationActionRow> {
    const action = await this.actions.findOne(tenantId, actionId);
    if (action.status !== 'pending') {
      throw new ConflictException(
        action.status === 'suggested'
          ? 'esta acao e uma sugestao: o nivel configurado nao permite execucao'
          : `acao ja resolvida (${action.status})`,
      );
    }
    // O degrau congelado manda: uma linha criada como sugestão nunca vira
    // execução, mesmo que a política tenha mudado depois.
    const frozen = resolveActionPolicy(action.actionType as never, {
      level: action.hitlLevel,
      minApproverRole: action.minApproverRole,
    });
    if (!isApprovable(frozen)) {
      throw new ConflictException(
        'esta acao nao e aprovavel (nivel configurado no momento do pedido)',
      );
    }

    // 🔒 Piso de papel = o MAIS ESTRITO entre o congelado e o vigente. Assim
    // apertar a política protege as pendências antigas, e afrouxá-la não abre
    // retroativamente o que exigia mais.
    const current = await this.policies.resolve(
      tenantId,
      action.actionType as never,
    );
    const required = roleSatisfies(
      frozen.minApproverRole,
      current.minApproverRole,
    )
      ? frozen.minApproverRole
      : current.minApproverRole;
    if (!roleSatisfies(approver.role, required)) {
      throw new ForbiddenException(
        `esta acao exige papel ${required} ou acima para aprovar`,
      );
    }
    return action;
  }

  private async execute(
    tenantId: string,
    action: AutomationActionRow,
    spec: AutomationSpec,
    actorUserId: string | null,
  ): Promise<AutomationActionRow> {
    // 🔒 Reserva antes de qualquer efeito: se outro caminho (redelivery em
    // paralelo, retomada) já pegou esta ação, aqui não sai nada.
    const claimed = await this.actions.claimExecution(tenantId, action.id);
    if (!claimed) {
      this.logger.log(
        `acao ${action.id} ja reservada por outra execucao; nada a fazer`,
      );
      return this.actions.findOne(tenantId, action.id);
    }

    const handler = this.handlers.get(action.actionType);
    if (!handler) {
      await this.actions.markFailed(
        tenantId,
        action.id,
        `tipo de acao nao suportado: ${action.actionType}`,
      );
      return this.actions.findOne(tenantId, action.id);
    }

    const payload = action.payload as Record<string, unknown>;
    const context: ActionContext = {
      tenantId,
      automationId: action.automationId,
      automationName: text(payload.automationName, 'automacao'),
      runId: action.runId,
      actionId: action.id,
      spec,
      observedValue:
        typeof payload.observedValue === 'number'
          ? payload.observedValue
          : null,
      summary: text(payload.summary),
      // O dono vem do payload (congelado no pedido); o ator é quem assina esta
      // execução. Ver a nota em ActionContext — trocar um pelo outro mandaria o
      // alerta para o aprovador em vez de para quem criou a automação.
      ownerUserId:
        typeof payload.ownerUserId === 'string' ? payload.ownerUserId : null,
      actorUserId,
    };

    try {
      const result = await handler.execute(context);
      this.logger.log(
        `acao ${action.actionType} executada (run ${action.runId}): ${result.detail}`,
      );
      return await this.actions.markExecuted(
        tenantId,
        action.id,
        result,
        actorUserId,
      );
    } catch (error) {
      const reason = sanitize(error);
      const kind = error instanceof Error ? error.name : typeof error;
      this.logger.warn(
        `acao ${action.actionType} falhou (run ${action.runId}): ${reason} [${kind}]`,
      );
      // Falha de ação NÃO relança: a linha `failed` com motivo é o desfecho, e
      // repetir pelo redelivery poderia duplicar um efeito parcial (metade dos
      // e-mails enviados, por exemplo).
      return this.actions.markFailed(tenantId, action.id, reason, actorUserId);
    }
  }

  // Avisa quem precisa agir: aprovadores (degrau `approve`) ou o dono da
  // automação (degrau `suggest`). Sem isto, "1 clique" seria um clique que
  // ninguém sabe que existe.
  private async announcePending(
    tenantId: string,
    action: AutomationActionRow,
    policy: ResolvedActionPolicy,
    createdBy: string | null,
  ): Promise<void> {
    const payload = action.payload as Record<string, unknown>;
    const name = text(payload.automationName, 'automacao');
    const summary = text(payload.summary);
    const pending = policy.level === 'approve';

    const targets = pending
      ? await this.recipients.approvers(tenantId, policy.minApproverRole)
      : await this.recipients.forAutomation(tenantId, createdBy);

    await this.notifications.createMany(
      tenantId,
      targets.map((target) => target.userId),
      {
        kind: pending
          ? APPROVAL_NOTIFICATION_KIND
          : SUGGESTION_NOTIFICATION_KIND,
        title: pending
          ? `Aprovacao pendente: ${name}`
          : `Sugestao da automacao: ${name}`,
        body: pending
          ? `${summary}\n\nAcao "${action.actionType}" aguardando aprovacao.`
          : `${summary}\n\nA automacao sugere "${action.actionType}". Nenhuma acao foi executada.`,
        automationId: action.automationId,
        actionId: action.id,
      },
    );
  }

  private buildPayload(
    spec: AutomationSpec,
    run: { observedValue: number | null; checkpoint: unknown },
    automationName: string | null,
    ownerUserId: string | null,
  ): Record<string, unknown> {
    const checkpoint = (run.checkpoint ?? null) as RunCheckpoint | null;
    return {
      automationName: automationName ?? 'automacao',
      ownerUserId,
      action: spec.action,
      channels: spec.channels,
      metric: spec.metric,
      source: spec.source,
      observedValue: run.observedValue,
      threshold: spec.condition.threshold,
      window: checkpoint?.window ?? null,
      warnings: checkpoint?.warnings ?? [],
      // Frase determinística (nunca de LLM): é o que o humano lê para decidir.
      summary: describeAutomationOutcome(spec, run.observedValue),
    };
  }
}
