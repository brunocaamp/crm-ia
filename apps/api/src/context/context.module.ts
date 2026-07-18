import { Global, Module } from '@nestjs/common';
import { OutboundContextService } from './outbound-context.service';
import { TenantContextService } from './tenant-context.service';

// Global: o contexto de tenant e transversal a toda a aplicacao.
@Global()
@Module({
  providers: [TenantContextService, OutboundContextService],
  exports: [TenantContextService, OutboundContextService],
})
export class ContextModule {}
