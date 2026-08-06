import { Role } from '../../authz/role';
import type {
  EmailMessage,
  EmailSender,
} from '../../notifications/email-sender';
import type { NotificationsService } from '../../notifications/notifications.service';
import type { AutomationRecipientsService } from '../automation-recipients.service';
import type { AutomationSpec } from '../spec/automation-spec';
import type { ActionContext } from './action-handler';
import { NotifyActionHandler } from './notify.handler';

const RECIPIENTS = [
  {
    userId: 'user-1',
    name: 'Ana',
    email: 'ana@example.com',
    role: Role.OPERATOR,
  },
  { userId: 'user-2', name: 'Bo', email: 'bo@example.com', role: Role.MANAGER },
];

function context(
  channels: AutomationSpec['channels'],
  actorUserId = 'user-1',
): ActionContext {
  return {
    tenantId: 'tenant-A',
    automationId: 'auto-1',
    automationName: 'CPL alto',
    runId: 'run-1',
    actionId: 'action-1',
    spec: {
      trigger: { type: 'cron', expression: '0 9 * * *' },
      source: 'meta_ads',
      metric: 'cpa',
      condition: { operator: 'gt', threshold: 50 },
      action: { type: 'notify', message: 'Olha o CPL' },
      channels,
      scope: {},
    },
    observedValue: 75,
    summary: 'CPA / CPL (Meta Ads) ficou em 75 e passou de 50.',
    ownerUserId: 'user-1',
    actorUserId,
  };
}

function build(
  options: {
    recipients?: typeof RECIPIENTS;
    emailDelivered?: boolean;
  } = {},
) {
  // Pedidos capturados numa lista tipada (em vez de `mock.calls`, que perde o
  // tipo dos argumentos com um jest.fn sem parametros declarados).
  const created: { userIds: readonly string[]; body: string; kind: string }[] =
    [];
  const createMany = jest.fn(
    (
      _tenantId: string,
      userIds: readonly string[],
      input: { kind: string; body: string },
    ) => {
      created.push({ userIds, kind: input.kind, body: input.body });
      return Promise.resolve([]);
    },
  );
  const notifications = { createMany } as unknown as NotificationsService;

  const askedFor: (string | null)[] = [];
  const forAutomation = jest.fn((_t: string, createdBy: string | null) => {
    askedFor.push(createdBy);
    return Promise.resolve(options.recipients ?? RECIPIENTS);
  });
  const recipients = {
    forAutomation,
  } as unknown as AutomationRecipientsService;

  const sent: EmailMessage[] = [];
  const email: EmailSender = {
    send: jest.fn((message: EmailMessage) => {
      sent.push(message);
      return Promise.resolve(
        options.emailDelivered === false
          ? {
              delivered: false,
              detail: 'SMTP nao configurado (defina SMTP_URL)',
            }
          : { delivered: true, detail: 'enviado por SMTP' },
      );
    }),
  };

  return {
    handler: new NotifyActionHandler(notifications, recipients, email),
    createMany,
    created,
    sent,
    askedFor,
  };
}

describe('NotifyActionHandler', () => {
  it('in-app: cria uma notificacao por destinatario', async () => {
    const t = build();
    const result = await t.handler.execute(context(['in_app']));

    expect(t.createMany).toHaveBeenCalledWith(
      'tenant-A',
      ['user-1', 'user-2'],
      expect.objectContaining({
        kind: 'automation.alert',
        title: 'Automacao: CPL alto',
        actionId: 'action-1',
      }),
    );
    expect(result.delivered).toEqual(['in_app']);
  });

  it('a mensagem da spec vai junto do resumo deterministico', async () => {
    const t = build();
    await t.handler.execute(context(['in_app']));
    expect(t.created[0].body).toContain('Olha o CPL');
    expect(t.created[0].body).toContain('passou de 50');
  });

  it('e-mail: envia para cada destinatario', async () => {
    const t = build();
    const result = await t.handler.execute(context(['in_app', 'email']));

    expect(t.sent.map((message) => message.to)).toEqual([
      'ana@example.com',
      'bo@example.com',
    ]);
    expect(result.delivered).toEqual(['in_app', 'email']);
  });

  it('🔴 SMTP indisponivel nao derruba a acao — o in-app vale e o motivo fica na trilha', async () => {
    const t = build({ emailDelivered: false });
    const result = await t.handler.execute(context(['in_app', 'email']));

    expect(result.delivered).toEqual(['in_app']);
    expect(result.skipped).toEqual(['email']);
    expect(JSON.stringify(result.emails)).toContain('SMTP nao configurado');
  });

  it('slack e registrado como NAO entregue (sem integracao, nao finge)', async () => {
    const t = build();
    const result = await t.handler.execute(context(['in_app', 'slack']));
    expect(result.skipped).toEqual(['slack']);
  });

  it('🔴 o alerta vai para o DONO da automacao, nao para quem aprovou', async () => {
    // Aprovar o alerta de outra pessoa nao transfere o alerta para voce.
    const t = build();
    await t.handler.execute(context(['in_app'], 'user-aprovador'));
    expect(t.askedFor).toEqual(['user-1']);
  });

  it('sem destinatario a acao FALHA (silencio nao e sucesso)', async () => {
    const t = build({ recipients: [] });
    await expect(t.handler.execute(context(['in_app']))).rejects.toThrow(
      /nenhum destinatario/,
    );
  });
});
