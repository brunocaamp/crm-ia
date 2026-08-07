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

const DEFAULT_SEND_TIMEOUT_MS = 10_000;

// Lido em RUNTIME (padrão dos guardrails de automação), não no import.
function sendTimeoutMs(): number {
  const raw = Number(process.env.EMAIL_SEND_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_SEND_TIMEOUT_MS;
}

class EmailTimeoutError extends Error {}

/**
 * 🔴 Teto de espera POR ENVIO.
 *
 * A aprovação de 1 clique executa a ação dentro do request, e um SMTP travado
 * seguraria a conexão HTTP pelos defaults do nodemailer (connectionTimeout de
 * 2min, socketTimeout de 10min). O teto vive aqui, e não nas opções do
 * transporte, porque `createTransport(url)` descarta opções de conexão quando
 * a configuração vem como URL — e porque assim vale para QUALQUER transporte.
 * O socket pendurado morre sozinho pelos timeouts do nodemailer; o que este
 * teto garante é que ninguém fica esperando por ele.
 */
async function withDeadline<T>(
  work: PromiseLike<T>,
  timeoutMs: number,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new EmailTimeoutError('deadline')),
          timeoutMs,
        );
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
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
    const timeoutMs = sendTimeoutMs();
    try {
      await withDeadline(
        this.transport().sendMail({
          from: fromAddress(),
          to: message.to,
          subject: message.subject,
          text: message.text,
        }),
        timeoutMs,
      );
      return { delivered: true, detail: 'enviado por SMTP' };
    } catch (error) {
      if (error instanceof EmailTimeoutError) {
        this.logger.error(
          `SMTP nao respondeu em ${timeoutMs}ms ao enviar para ${message.to}`,
        );
        return {
          delivered: false,
          detail: `SMTP nao respondeu em ${timeoutMs}ms`,
        };
      }
      const kind = error instanceof Error ? error.name : typeof error;
      this.logger.error(`falha ao enviar e-mail para ${message.to} [${kind}]`);
      return { delivered: false, detail: `falha no envio por SMTP [${kind}]` };
    }
  }
}
