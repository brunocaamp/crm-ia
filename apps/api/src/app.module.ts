import { Module } from '@nestjs/common';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { AiClientModule } from './ai-client/ai-client.module';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { AuthModule } from './auth/auth.module';
import { AutomationsModule } from './automations/automations.module';
import { JwtAuthGuard } from './auth/guards/jwt-auth.guard';
import { RolesGuard } from './authz/roles.guard';
import { ContextModule } from './context/context.module';
import { TenantContextInterceptor } from './context/tenant-context.interceptor';
import { ConversationsModule } from './conversations/conversations.module';
import { DashboardsModule } from './dashboards/dashboards.module';
import { DataSourcesModule } from './data-sources/data-sources.module';
import { DbModule } from './db/db.module';
import { DiagnosticsModule } from './diagnostics/diagnostics.module';
import { EtlModule } from './etl/etl.module';
import { FoldersModule } from './folders/folders.module';
import { HealthModule } from './health/health.module';
import { InternalModule } from './internal/internal.module';
import { KanbanModule } from './kanban/kanban.module';
import { LoggerModule } from './logger/logger.module';
import { MemoryModule } from './memory/memory.module';
import { MetricsModule } from './metrics/metrics.module';
import { NotificationsModule } from './notifications/notifications.module';
import { ProjectsModule } from './projects/projects.module';
import { TenantsModule } from './tenants/tenants.module';

@Module({
  imports: [
    LoggerModule,
    ContextModule,
    DbModule,
    AuthModule,
    ProjectsModule,
    FoldersModule,
    ConversationsModule,
    DataSourcesModule,
    EtlModule,
    MetricsModule,
    DashboardsModule,
    KanbanModule,
    AutomationsModule,
    NotificationsModule,
    MemoryModule,
    TenantsModule,
    HealthModule,
    AiClientModule,
    DiagnosticsModule,
    InternalModule,
  ],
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
