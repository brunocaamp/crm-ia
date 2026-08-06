import { Module } from '@nestjs/common';
import { DbModule } from '../db/db.module';
import {
  EMAIL_SENDER,
  LoggingEmailSender,
  SmtpEmailSender,
} from './email-sender';
import { NotificationsController } from './notifications.controller';
import { NotificationsService } from './notifications.service';

// Notificações in-app + e-mail (F3-T6). Módulo próprio (uma responsabilidade):
// o motor de automações é só o primeiro produtor; qualquer módulo futuro
// notifica pela mesma porta.
//
// O sender é escolhido no BOOT pela presença de `SMTP_URL`: com env, SMTP real;
// sem env, o sender de log que devolve `delivered:false`. Nunca quebra o boot
// por falta de e-mail configurado, e nunca finge que entregou. Testes trocam o
// token `EMAIL_SENDER` por um fake (padrão do EVENT_BUS).
@Module({
  imports: [DbModule],
  controllers: [NotificationsController],
  providers: [
    NotificationsService,
    {
      provide: EMAIL_SENDER,
      useFactory: () =>
        process.env.SMTP_URL ? new SmtpEmailSender() : new LoggingEmailSender(),
    },
  ],
  exports: [NotificationsService, EMAIL_SENDER],
})
export class NotificationsModule {}
