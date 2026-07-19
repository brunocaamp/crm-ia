import { Module } from '@nestjs/common';
import { AiClientModule } from '../ai-client/ai-client.module';
import { DiagnosticsController } from './diagnostics.controller';

@Module({
  imports: [AiClientModule],
  controllers: [DiagnosticsController],
})
export class DiagnosticsModule {}
