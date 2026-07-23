import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

import redis.asyncio as redis
from fastapi import FastAPI, Request, Response
from fastapi.responses import JSONResponse

from ai.agents.executor import AgentExecutor
from ai.agents.registry import AgentRegistry, default_registry
from ai.agents.router import router as agents_router
from ai.config import Settings, load_settings
from ai.gateway.breaker import CircuitBreaker
from ai.gateway.costs import CostTracker
from ai.gateway.router import router as gateway_router
from ai.gateway.service import GatewayService, build_adapters
from ai.redis_client import build_redis
from ai.tracing import current_trace_id, setup_logging, setup_tracing

logger = logging.getLogger(__name__)


def create_app(
    *,
    settings: Settings | None = None,
    redis_client: redis.Redis | None = None,
    gateway: GatewayService | None = None,
    agent_registry: AgentRegistry | None = None,
) -> FastAPI:
    """Factory do app (F1-T1). Parametros opcionais permitem injetar fakes
    nos testes (fakeredis, adapters mockados, registro de agentes) sem tocar
    em env global."""
    resolved_settings = settings or load_settings()

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        yield
        await app.state.redis.aclose()

    app = FastAPI(title="crm-ia AI service", lifespan=lifespan)
    # tracing primeiro: registra o TracerProvider real (com o resource
    # service.name) antes do LoggingInstrumentor capturar a referencia — na
    # ordem inversa, os logs saem com service_name vazio.
    setup_tracing(app)
    setup_logging()

    client = redis_client if redis_client is not None else build_redis(resolved_settings.redis_url)
    costs = CostTracker(client, resolved_settings)
    app.state.redis = client
    app.state.costs = costs
    app.state.gateway = gateway or GatewayService(
        build_adapters(resolved_settings),
        CircuitBreaker(client),
        costs,
        resolved_settings,
    )
    # Agentes (F1-T4) executam sobre o gateway ja resolvido (in-process).
    app.state.agent_registry = agent_registry or default_registry()
    app.state.agent_executor = AgentExecutor(app.state.gateway)

    @app.get("/health")
    def health(response: Response) -> dict[str, str]:
        # X-Trace-Id no header de resposta: e o que apps/api compara com a sua
        # propria trace ativa pra provar a correlacao api<->ai (F0-T6).
        response.headers["X-Trace-Id"] = current_trace_id()
        logger.info("health check ok")
        return {"status": "ok"}

    @app.get("/ready")
    async def ready(request: Request) -> JSONResponse:
        # Readiness de verdade (F1-T1): o gateway depende do Redis para cost
        # caps/breaker/contadores — sem Redis, o servico nao esta pronto.
        try:
            await request.app.state.redis.ping()
        except Exception:
            logger.exception("readiness falhou: Redis inacessivel")
            return JSONResponse(status_code=503, content={"status": "unavailable"})
        return JSONResponse(content={"status": "ok"})

    app.include_router(gateway_router)
    app.include_router(agents_router)
    return app


app = create_app()
