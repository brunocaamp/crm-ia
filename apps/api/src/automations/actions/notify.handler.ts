import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  EMAIL_SENDER,
  type EmailSender,
} from '../../notifications/email-sender';
import { NotificationsService } from '../../notifications/notifications.service';
import { AutomationRecipientsService } from '../automation-recipients.service';
import {
  ActionExecutionError,
  type ActionContext,
  type ActionHandler,
  type ActionResult,
} from './action-handler';

export const NOTIFICATION_KIND = 'automation.alert';

// Ação `notify` (F3-T6): in-app + e-mail.
//
// Os canais vêm da spec (`channels`, validada na F3-T3). `slack` está na
// allowlist desde aquele card mas NÃO é entregue aqui — sem app Slack, dizer
// "avisei no Slack" seria mentira na auditoria. O resultado registra o canal
// como não entregue, com motivo.
@Injectable()
export class NotifyActionHandler implements ActionHandler {
  readonly actionType = 'notify';
  private readonly logger = new Logger(NotifyActionHandler.name);

  constructor(
    private readonly notifications: NotificationsService,
    private readonly recipients: AutomationRecipientsService,
    @Inject(EMAIL_SENDER) private readonly email: EmailSender,
  ) {}

  async execute(context: ActionContext): Promise<ActionResult> {
    const { spec } = context;
    // Destinatário é o DONO da automação, não quem executou: aprovar o alerta
    // de outra pessoa não transfere o alerta para você.
    const targets = await this.recipients.forAutomation(
      context.tenantId,
      context.ownerUserId,
    );
    if (targets.length === 0) {
      // Notificar ninguém não é sucesso: quem configurou o alerta precisa
      // descobrir isso pela trilha, não pelo silêncio.
      throw new ActionExecutionError(
        'nenhum destinatario para a notificacao (automacao sem dono e sem gestores)',
      );
    }

    const title = `Automacao: ${context.automationName}`;
    const message = spec.action.type === 'notify' ? spec.action.message : null;
    const body = message ? `${message}\n\n${context.summary}` : context.summary;

    const channels = new Set(spec.channels);
    const delivered: string[] = [];
    const skipped: string[] = [];

    if (channels.has('in_app')) {
      await this.notifications.createMany(
        context.tenantId,
        targets.map((target) => target.userId),
        {
          kind: NOTIFICATION_KIND,
          title,
          body,
          automationId: context.automationId,
          actionId: context.actionId,
        },
      );
      delivered.push('in_app');
    }

    const emails: { to: string; delivered: boolean; detail: string }[] = [];
    if (channels.has('email')) {
      for (const target of targets) {
        // Falha de e-mail NÃO derruba a ação: o in-app já valeu e o motivo fica
        // registrado. Um SMTP fora do ar não pode apagar o alerta inteiro.
        const result = await this.email.send({
          to: target.email,
          subject: title,
          text: body,
        });
        emails.push({ to: target.email, ...result });
      }
      if (emails.some((entry) => entry.delivered)) {
        delivered.push('email');
      } else {
        skipped.push('email');
      }
    }

    if (channels.has('slack')) {
      skipped.push('slack');
      this.logger.warn(
        `acao ${context.actionId}: canal slack pedido, mas nao ha integracao (F3-T6 entrega in-app e e-mail)`,
      );
    }

    return {
      detail: `notificacao para ${targets.length} destinatario(s)`,
      recipients: targets.map((target) => target.userId),
      delivered,
      skipped,
      emails,
    };
  }
}
