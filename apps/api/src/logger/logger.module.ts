import { Module } from '@nestjs/common';
import { trace } from '@opentelemetry/api';
import { LoggerModule as PinoLoggerModule } from 'nestjs-pino';

// Log estruturado (JSON) com trace_id/span_id da span OTel ativa em toda
// linha — correlaciona com as traces no Jaeger. JSON por padrao (e o que
// "logging estruturado" significa); LOG_PRETTY=true so pra leitura local.
@Module({
  imports: [
    PinoLoggerModule.forRoot({
      pinoHttp: {
        level: process.env.LOG_LEVEL ?? 'info',
        mixin() {
          const span = trace.getActiveSpan();
          if (!span) {
            return {};
          }
          const ctx = span.spanContext();
          return { trace_id: ctx.traceId, span_id: ctx.spanId };
        },
        transport:
          process.env.LOG_PRETTY === 'true'
            ? { target: 'pino-pretty', options: { singleLine: true } }
            : undefined,
      },
    }),
  ],
  exports: [PinoLoggerModule],
})
export class LoggerModule {}
