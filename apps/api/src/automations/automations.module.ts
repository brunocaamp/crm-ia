import { Module } from '@nestjs/common';
import { BusModule } from '../bus/bus.module';
import { DbModule } from '../db/db.module';
import { AutomationsController } from './automations.controller';
import { AutomationsService } from './automations.service';

// Motor de automações — schema declarativo + validação + versionamento (F3-T3).
// TenantContextService/OutboundContextService vêm do ContextModule (@Global).
// Execução (F3-T5) e NL (F3-T4) são módulos futuros.
@Module({
  imports: [DbModule, BusModule],
  controllers: [AutomationsController],
  providers: [AutomationsService],
})
export class AutomationsModule {}
