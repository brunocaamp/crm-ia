// Bootstrap de observabilidade (F0-T6): traces via OTLP + auto-instrumentacao
// (http, express, pg, ioredis, axios). So inicializa quando importado — nao
// tem efeito colateral em nenhum outro modulo. main.ts importa isto como a
// PRIMEIRA linha, antes de qualquer outro import: e assim que a
// auto-instrumentacao consegue interceptar os modulos (http/pg/ioredis)
// antes deles serem exigidos por AppModule.
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { NodeSDK } from '@opentelemetry/sdk-node';
import { PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { ATTR_SERVICE_NAME } from '@opentelemetry/semantic-conventions';

export const SERVICE_NAME = 'crm-ia-api';

function otlpTracesEndpoint(): string {
  return `${process.env.OTEL_EXPORTER_OTLP_ENDPOINT ?? 'http://localhost:4318'}/v1/traces`;
}

// Jaeger (o backend de traces deste projeto) NAO recebe OTLP metrics — so
// traces. Por isso metricas tem uma env separada e ficam sem exporter
// (metricas "conectadas", nao "exportadas") ate alguem configurar um backend
// de metricas de verdade. Sem isso, todo export tentado contra o Jaeger
// falharia pra sempre.
function otlpMetricsEndpoint(): string | undefined {
  const base = process.env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT;
  return base ? `${base}/v1/metrics` : undefined;
}

const metricsEndpoint = otlpMetricsEndpoint();

const sdk = new NodeSDK({
  resource: resourceFromAttributes({ [ATTR_SERVICE_NAME]: SERVICE_NAME }),
  traceExporter: new OTLPTraceExporter({ url: otlpTracesEndpoint() }),
  metricReader: metricsEndpoint
    ? new PeriodicExportingMetricReader({
        exporter: new OTLPMetricExporter({ url: metricsEndpoint }),
      })
    : undefined,
  instrumentations: [getNodeAutoInstrumentations()],
});

sdk.start();
