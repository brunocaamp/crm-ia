import { Module } from '@nestjs/common';
import { BusModule } from '../bus/bus.module';
import { DbModule } from '../db/db.module';
import { ProjectsController } from './projects.controller';
import { ProjectsService } from './projects.service';

// TenantContextService/OutboundContextService vem do ContextModule (@Global).
@Module({
  imports: [DbModule, BusModule],
  controllers: [ProjectsController],
  providers: [ProjectsService],
})
export class ProjectsModule {}
