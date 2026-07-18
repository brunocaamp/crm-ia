import { Module } from '@nestjs/common';
import { DbModule } from '../db/db.module';
import { ProjectsController } from './projects.controller';
import { ProjectsService } from './projects.service';

// TenantContextService vem do ContextModule (@Global).
@Module({
  imports: [DbModule],
  controllers: [ProjectsController],
  providers: [ProjectsService],
})
export class ProjectsModule {}
