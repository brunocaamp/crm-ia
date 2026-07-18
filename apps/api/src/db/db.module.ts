import { Module } from '@nestjs/common';
import { TenantDbService } from './tenant-db.service';

// Exporta APENAS o TenantDbService — nenhum pool/drizzle cru sai daqui.
// Todo acesso a dados passa por withTenant().
@Module({
  providers: [TenantDbService],
  exports: [TenantDbService],
})
export class DbModule {}
