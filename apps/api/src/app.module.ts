import { Module } from '@nestjs/common';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { AuthModule } from './auth/auth.module';
import { JwtAuthGuard } from './auth/guards/jwt-auth.guard';
import { RolesGuard } from './authz/roles.guard';
import { ContextModule } from './context/context.module';
import { TenantContextInterceptor } from './context/tenant-context.interceptor';
import { DbModule } from './db/db.module';
import { ProjectsModule } from './projects/projects.module';

@Module({
  imports: [ContextModule, DbModule, AuthModule, ProjectsModule],
  controllers: [AppController],
  providers: [
    AppService,
    // Ordem importa: JwtAuthGuard autentica e popula req.user; RolesGuard le
    // req.user depois. Ambos globais — auth e o default (fail-safe).
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    { provide: APP_GUARD, useClass: RolesGuard },
    // Roda depois dos guards: publica o principal no AsyncLocalStorage para
    // toda a request autenticada.
    { provide: APP_INTERCEPTOR, useClass: TenantContextInterceptor },
  ],
})
export class AppModule {}
