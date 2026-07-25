import { Module } from '@nestjs/common';
import { FoldersModule } from '../folders/folders.module';
import { ProjectsModule } from '../projects/projects.module';
import { InternalCrmController } from './internal-crm.controller';
import { InternalServiceGuard } from './internal-service.guard';

@Module({
  imports: [ProjectsModule, FoldersModule],
  controllers: [InternalCrmController],
  providers: [InternalServiceGuard],
})
export class InternalModule {}
