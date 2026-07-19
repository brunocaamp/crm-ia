"""Bootstrap de observabilidade (F0-T6): traces + metricas via OTLP, logs
estruturados (JSON) correlacionados por trace_id.

So inicializa quando setup_tracing()/setup_logging() sao chamados
explicitamente (a partir de main.py) — nao ha efeito colateral no import
deste modulo, entao importar ai.tracing em um teste nao dispara nada.
"""

import logging
import os

from fastapi import FastAPI
from opentelemetry import metrics, trace
from opentelemetry.exporter.otlp.proto.http.metric_exporter import OTLPMetricExporter
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from opentelemetry.instrumentation.fastapi import FastAPIInstrumentor
from opentelemetry.instrumentation.logging import LoggingInstrumentor
from opentelemetry.sdk.metrics import MeterProvider
from opentelemetry.sdk.metrics.export import PeriodicExportingMetricReader
from opentelemetry.sdk.resources import SERVICE_NAME, Resource
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor
from pythonjsonlogger.json import JsonFormatter

SERVICE_NAME_VALUE = "crm-ia-ai"

_LOG_FORMAT = (
    "%(asctime)s %(levelname)s %(name)s %(message)s "
    "%(otelTraceID)s %(otelSpanID)s %(otelServiceName)s"
)
_RENAME_FIELDS = {
    "asctime": "timestamp",
    "levelname": "level",
    "otelTraceID": "trace_id",
    "otelSpanID": "span_id",
    "otelServiceName": "service_name",
}


def _otlp_traces_endpoint() -> str:
    return os.environ.get("OTEL_EXPORTER_OTLP_ENDPOINT", "http://localhost:4318")


def _otlp_metrics_endpoint() -> str | None:
    # Jaeger (o backend de traces deste projeto) NAO recebe OTLP metrics —
    # so traces. Por isso metricas tem uma env separada e ficam sem exporter
    # (MeterProvider sem reader, so registrado) enquanto ninguem configurar
    # um backend de metricas de verdade. Sem isso, cada export tentado contra
    # o Jaeger falharia com 404 a cada intervalo, pra sempre.
    return os.environ.get("OTEL_EXPORTER_OTLP_METRICS_ENDPOINT")


# Guards de idempotencia (F1-T1): create_app() pode ser chamado varias vezes
# nos testes; providers globais/LoggingInstrumentor so podem ser registrados
# uma vez por processo (re-registrar gera warning/erro do OTel). A
# instrumentacao do FastAPI continua por-app.
_LOGGING_INITIALIZED = False
_TRACING_GLOBALS_INITIALIZED = False


def setup_logging() -> None:
    """Log estruturado em JSON, com trace_id/span_id injetados pelo
    LoggingInstrumentor — cada linha correlaciona com a trace correspondente
    no Jaeger. Nao usa o sinal "Logs" do OTel (menos maduro); e so JSON com a
    chave certa.
    """
    global _LOGGING_INITIALIZED
    if _LOGGING_INITIALIZED:
        return
    _LOGGING_INITIALIZED = True
    handler = logging.StreamHandler()
    handler.setFormatter(JsonFormatter(_LOG_FORMAT, rename_fields=_RENAME_FIELDS))
    root = logging.getLogger()
    root.handlers = [handler]
    root.setLevel(logging.INFO)

    # inject_trace_context=True: anexa otelTraceID/otelSpanID/otelServiceName
    # aos LogRecords sem mexer no formato (injecao de contexto e opt-in na
    # lib; sem essa flag ela nao faz nada e os campos ficam vazios).
    LoggingInstrumentor().instrument(inject_trace_context=True)


def setup_tracing(app: FastAPI) -> None:
    """Traces via OTLP (endpoint configuravel por env — aponta para o Jaeger
    do docker-compose por padrao em dev) e instrumentacao automatica do
    FastAPI (extrai o header `traceparent` recebido e continua a trace do
    chamador). Tambem registra um MeterProvider (metricas "conectadas" —
    ver _otlp_metrics_endpoint) e a correlacao de logs com trace_id.
    """
    global _TRACING_GLOBALS_INITIALIZED
    if not _TRACING_GLOBALS_INITIALIZED:
        _TRACING_GLOBALS_INITIALIZED = True
        resource = Resource.create({SERVICE_NAME: SERVICE_NAME_VALUE})

        tracer_provider = TracerProvider(resource=resource)
        trace_exporter = OTLPSpanExporter(endpoint=f"{_otlp_traces_endpoint()}/v1/traces")
        tracer_provider.add_span_processor(BatchSpanProcessor(trace_exporter))
        trace.set_tracer_provider(tracer_provider)

        metrics_endpoint = _otlp_metrics_endpoint()
        metric_readers = []
        if metrics_endpoint:
            metric_exporter = OTLPMetricExporter(endpoint=f"{metrics_endpoint}/v1/metrics")
            metric_readers.append(PeriodicExportingMetricReader(metric_exporter))
        meter_provider = MeterProvider(resource=resource, metric_readers=metric_readers)
        metrics.set_meter_provider(meter_provider)

    FastAPIInstrumentor.instrument_app(app)


def current_trace_id() -> str:
    """trace_id (32 hex) da span ativa no momento da chamada, ou 32 zeros se
    nao houver span ativa (sem tracer provider configurado, por exemplo)."""
    span_context = trace.get_current_span().get_span_context()
    return format(span_context.trace_id, "032x")
