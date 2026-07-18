import { INestApplication, ValidationPipe } from '@nestjs/common';

// Compartilhado entre main.ts e os testes e2e — para o app de teste se
// comportar exatamente como o de producao (mesmos pipes/guards globais).
export function configureApp(app: INestApplication): void {
  app.useGlobalPipes(
    new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true }),
  );
}
