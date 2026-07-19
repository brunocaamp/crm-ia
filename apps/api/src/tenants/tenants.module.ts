import { Module } from '@nestjs/common';
import { DbModule } from '../db/db.module';
import { TenantsController } from './tenants.controller';
import { TenantsService } from './tenants.service';

// TenantContextService vem do ContextModule (@Global).
@Module({
  imports: [DbModule],
  controllers: [TenantsController],
  providers: [TenantsService],
})
export class TenantsModule {}
