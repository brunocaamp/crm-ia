import { Injectable, Logger } from '@nestjs/common';
import { createTransport, type Transporter } from 'nodemailer';

export const EMAIL_SENDER = 'EMAIL_SENDER';

export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
}

export interface EmailResult {
  // 🔴 NUNCA `true` sem entrega de verdade: o resultado vai para a auditoria da
  // ação, e "avisei por e-mail" precisa ser fato, não intenção.
  delivered: boolean;
  detail: string;
}

export interface EmailSender {
  send(message: EmailMessage): Promise<EmailResult>;
}

function fromAddress(): string {
  return process.env.EMAIL_FROM ?? 'no-reply@crm-ia.local';
}

// Default do ambiente sem SMTP: registra a intenção e devolve `delivered:false`.
// Deliberadamente honesto — um sender que devolvesse `true` faria a trilha de
// auditoria mentir e ninguém descobriria que o e-mail nunca sai.
@Injectable()
export class LoggingEmailSender implements EmailSender {
  private readonly logger = new Logger(LoggingEmailSender.name);

  send(message: EmailMessage): Promise<EmailResult> {
    this.logger.log(
      `[e-mail nao enviado: SMTP_URL ausente] para=${message.to} assunto="${message.subject}"`,
    );
    return Promise.resolve({
      delivered: false,
      detail: 'SMTP nao configurado (defina SMTP_URL)',
    });
  }
}

// Envio real por SMTP. Ligado só quando `SMTP_URL` existe (ver a factory do
// módulo) — sem env, o app sobe com o sender de log em vez de quebrar no boot.
//
// 🔒 Erro do servidor de e-mail NUNCA ecoa cru (pode carregar credencial na
// mensagem, como o resto das integrações do projeto): só o nome do erro,
// sanitizado. Falha de e-mail também não derruba a ação — vira
// `delivered:false` com o motivo, e o canal in-app segue valendo.
@Injectable()
export class SmtpEmailSender implements EmailSender {
  private readonly logger = new Logger(SmtpEmailSender.name);
  private transporter?: Transporter;

  constructor(private readonly transportFactory = createTransport) {}

  private transport(): Transporter {
    this.transporter ??= this.transportFactory(process.env.SMTP_URL ?? '');
    return this.transporter;
  }

  async send(message: EmailMessage): Promise<EmailResult> {
    try {
      await this.transport().sendMail({
        from: fromAddress(),
        to: message.to,
        subject: message.subject,
        text: message.text,
      });
      return { delivered: true, detail: 'enviado por SMTP' };
    } catch (error) {
      const kind = error instanceof Error ? error.name : typeof error;
      this.logger.error(`falha ao enviar e-mail para ${message.to} [${kind}]`);
      return { delivered: false, detail: `falha no envio por SMTP [${kind}]` };
    }
  }
}
