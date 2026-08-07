import { LoggingEmailSender, SmtpEmailSender } from './email-sender';

// O SMTP real nao e exercitado aqui (nao ha servidor de e-mail neste
// ambiente): o transporte e um stub. O que se prova e o CONTRATO — em especial
// que `delivered` nunca vira `true` sem envio.

describe('LoggingEmailSender', () => {
  it('🔴 nunca finge que entregou', async () => {
    const result = await new LoggingEmailSender().send({
      to: 'ana@example.com',
      subject: 'Alerta',
      text: 'corpo',
    });
    expect(result.delivered).toBe(false);
    expect(result.detail).toMatch(/SMTP_URL/);
  });
});

describe('SmtpEmailSender', () => {
  const original = { ...process.env };
  afterEach(() => {
    process.env = { ...original };
  });

  it('envia pelo transporte e reporta entrega', async () => {
    process.env.EMAIL_FROM = 'alertas@crm-ia.test';
    const sendMail = jest.fn(() => Promise.resolve({}));
    const sender = new SmtpEmailSender((() => ({ sendMail })) as never);

    const result = await sender.send({
      to: 'ana@example.com',
      subject: 'Alerta',
      text: 'corpo',
    });

    expect(sendMail).toHaveBeenCalledWith({
      from: 'alertas@crm-ia.test',
      to: 'ana@example.com',
      subject: 'Alerta',
      text: 'corpo',
    });
    expect(result.delivered).toBe(true);
  });

  it('🔒 falha do servidor NAO ecoa a mensagem crua (pode ter credencial)', async () => {
    const sendMail = jest.fn(() =>
      Promise.reject(new Error('535 auth failed user=admin pass=hunter2')),
    );
    const sender = new SmtpEmailSender((() => ({ sendMail })) as never);

    const result = await sender.send({
      to: 'ana@example.com',
      subject: 'Alerta',
      text: 'corpo',
    });

    expect(result.delivered).toBe(false);
    expect(result.detail).not.toContain('hunter2');
    expect(result.detail).toMatch(/falha no envio/);
  });

  it('🔴 SMTP travado nao segura quem espera: devolve nao-entregue no teto', async () => {
    // A aprovacao de 1 clique executa a acao dentro do request; sem teto, os
    // defaults do nodemailer (socketTimeout de 10min) segurariam a conexao HTTP.
    process.env.EMAIL_SEND_TIMEOUT_MS = '20';
    const sendMail = jest.fn(() => new Promise(() => {})); // nunca resolve
    const sender = new SmtpEmailSender((() => ({ sendMail })) as never);

    const result = await sender.send({ to: 'a@b.c', subject: 's', text: 't' });

    expect(result.delivered).toBe(false);
    expect(result.detail).toMatch(/nao respondeu em 20ms/);
  });

  it('reusa o transporte entre envios', async () => {
    const sendMail = jest.fn(() => Promise.resolve({}));
    const factory = jest.fn(() => ({ sendMail }));
    const sender = new SmtpEmailSender(factory as never);

    await sender.send({ to: 'a@b.c', subject: 's', text: 't' });
    await sender.send({ to: 'a@b.c', subject: 's', text: 't' });

    expect(factory).toHaveBeenCalledTimes(1);
    expect(sendMail).toHaveBeenCalledTimes(2);
  });
});
