import logging

from fastapi import FastAPI, Response

from ai.tracing import current_trace_id, setup_logging, setup_tracing

# tracing primeiro: registra o TracerProvider real (com o resource
# service.name) antes do LoggingInstrumentor capturar a referencia — na
# ordem inversa, os logs saem com service_name vazio (pega o provider
# default no momento da instrumentacao, nao o real).
app = FastAPI(title="crm-ia AI service")
setup_tracing(app)
setup_logging()
logger = logging.getLogger(__name__)


@app.get("/health")
def health(response: Response) -> dict[str, str]:
    # X-Trace-Id no header de resposta: e o que apps/api compara com a sua
    # propria trace ativa pra provar a correlacao api<->ai (F0-T6).
    response.headers["X-Trace-Id"] = current_trace_id()
    logger.info("health check ok")
    return {"status": "ok"}


@app.get("/ready")
def ready() -> dict[str, str]:
    # Placeholder honesto: este servico ainda nao tem Postgres/Redis/vector
    # store proprios (F0-T1..T6 nao os wireiam aqui) — quando existirem,
    # /ready passa a checa-los de verdade, igual ao /ready de apps/api.
    return {"status": "ok"}
