import { HttpModule } from '@nestjs/axios';
import { Module } from '@nestjs/common';
import { BusModule } from '../bus/bus.module';
import { DbModule } from '../db/db.module';
import { RedisModule } from '../redis/redis.module';
import { DataSourceConnectionsController } from './data-source-connections.controller';
import { DataSourceConnectionsService } from './data-source-connections.service';
import { DataSourceOAuthService } from './data-source-oauth.service';
import { DataSourceRefreshService } from './data-source-refresh.service';
import { ProviderOAuthClient } from './provider-oauth.client';
import { RefreshSchedulerService } from './refresh-scheduler.service';
import { TokenCipherService } from './token-cipher.service';

// Fontes de dados + cofre de credenciais + refresh (F2-T1). TenantContextService
// vem do ContextModule (@Global). HttpModule proprio (timeout maior que o do
// ai-client): as chamadas OAuth vao para provedores externos (Meta/Google).
@Module({
  imports: [
    DbModule,
    BusModule,
    RedisModule,
    HttpModule.register({ timeout: 8000 }),
  ],
  controllers: [DataSourceConnectionsController],
  providers: [
    TokenCipherService,
    ProviderOAuthClient,
    DataSourceConnectionsService,
    DataSourceOAuthService,
    DataSourceRefreshService,
    RefreshSchedulerService,
  ],
  // DataSourceConnectionsService e exportado para o EtlModule (F2-T3): os
  // adapters reais precisam do token do cofre. Continua sendo o UNICO dono da
  // decriptacao — quem importa recebe o token, nunca o ciphertext.
  exports: [
    RefreshSchedulerService,
    DataSourceRefreshService,
    DataSourceConnectionsService,
  ],
})
export class DataSourcesModule {}
