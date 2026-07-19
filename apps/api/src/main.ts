// Precisa ser a 1a linha: a auto-instrumentacao do OTel so consegue
// interceptar http/pg/ioredis se rodar ANTES desses modulos serem
// importados por NestFactory/AppModule.
import './tracing';

import { NestFactory } from '@nestjs/core';
import { Logger } from 'nestjs-pino';
import { configureApp } from './app.config';
import { AppModule } from './app.module';

async function bootstrap() {
  const app = await NestFactory.create(AppModule, { bufferLogs: true });
  app.useLogger(app.get(Logger));
  configureApp(app);
  await app.listen(process.env.PORT ?? 3000);
}
void bootstrap();
