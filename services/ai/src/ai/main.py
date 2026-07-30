import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

import httpx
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
from ai.mcp.catalog import McpServerConfig
from ai.mcp.host import McpHost
from ai.mcp.router import router as mcp_router
from ai.mcp.tokens import TokenStore
from ai.mcp.transport import build_http_client
from ai.mcp_servers.app import (
    CRM_PATH,
    META_PATH,
    METRICS_PATH,
    RUNRUNIT_PATH,
    build_internal_mcp_app,
)
from ai.mcp_servers.credentials import CredentialStore
from ai.mcp_servers.router import router as integrations_router
from ai.redis_client import build_redis
from ai.tracing import current_trace_id, setup_logging, setup_tracing

logger = logging.getLogger(__name__)

# Host fake do mount ASGI dos servers MCP de 1a parte (F1-T6) — nunca resolve
# DNS de verdade, so casa o prefixo no `mounts=` do httpx (ver
# `ai/mcp/transport.py`). Trocar por um deploy separado no futuro e so trocar
# a URL aqui por um endereco de rede real — o resto (McpHost/McpClient) nao muda.
_INTERNAL_MCP_HOST = "http://mcp-internal.local"


def _first_party_catalog(settings: Settings) -> dict[str, McpServerConfig]:
    """Os servers MCP de 1a parte (F1-T6 + metricas na F2-T10): sempre presentes
    no catalogo (nao dependem de `AI_MCP_SERVERS`, que e so para terceiros
    genuinos), `auth_mode="static"` — sem OAuth (nenhum tem Authorization Server
    real)."""

    def _entry(server_id: str, path: str) -> McpServerConfig:
        url = f"{_INTERNAL_MCP_HOST}{path}"
        return McpServerConfig(
            id=server_id,
            url=url,
            client_id="internal",
            resource=url,
            auth_mode="static",
            static_token=settings.internal_mcp_token,
        )

    return {
        "crm": _entry("crm", CRM_PATH),
        "meta": _entry("meta", META_PATH),
        "runrunit": _entry("runrunit", RUNRUNIT_PATH),
        "metrics": _entry("metrics", METRICS_PATH),
    }


def create_app(
    *,
    settings: Settings | None = None,
    redis_client: redis.Redis | None = None,
    gateway: GatewayService | None = None,
    agent_registry: AgentRegistry | None = None,
    mcp_host: McpHost | None = None,
) -> FastAPI:
    """Factory do app (F1-T1). Parametros opcionais permitem injetar fakes
    nos testes (fakeredis, adapters mockados, registro de agentes, MCP host com
    httpx.MockTransport) sem tocar em env global."""
    resolved_settings = settings or load_settings()

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        yield
        await app.state.redis.aclose()
        # httpx do MCP: so fechamos o que ESTE app criou (nao o injetado em teste).
        if app.state.mcp_http is not None:
            await app.state.mcp_http.aclose()
        if app.state.mcp_outbound_http is not None:
            await app.state.mcp_outbound_http.aclose()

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
    app.state.agent_registry = agent_registry or default_registry(resolved_settings)
    app.state.agent_executor = AgentExecutor(app.state.gateway)

    # Credenciais externas por tenant (F1-T6: Meta/Runrun.it) — mesma
    # instancia usada pelo router de credenciais (abaixo) e pelos handlers das
    # tools montadas em build_internal_mcp_app.
    credentials = CredentialStore(client)
    app.state.credential_store = credentials

    # MCP Host (F1-T5): cliente OAuth de servers MCP externos, escopado por
    # tenant. Se injetado (teste), usamos o httpx do teste e nao criamos/fechamos
    # nenhum client aqui; senao, este app possui e fecha o seu httpx no lifespan.
    if mcp_host is not None:
        app.state.mcp_host = mcp_host
        app.state.mcp_http = None
        app.state.mcp_outbound_http = None
    else:
        # Client separado para trafego de SAIDA de verdade (apps/api, Meta,
        # Runrun.it) — o mcp_http (abaixo) so fala com servers MCP (rede real
        # para terceiros OAuth; ASGI em memoria para os 3 de 1a parte).
        outbound_http = httpx.AsyncClient(timeout=30.0)
        internal_app = build_internal_mcp_app(
            redis_client=client,
            outbound_http=outbound_http,
            api_base_url=resolved_settings.api_base_url,
            internal_service_token=resolved_settings.internal_service_token or "",
            static_token=resolved_settings.internal_mcp_token,
            credentials=credentials,
            cache_ttl_seconds=resolved_settings.mcp_cache_ttl_seconds,
        )
        # cliente sem persistencia de cookies (isolamento cross-tenant no jar);
        # `mounts` roteia o host interno pro ASGI transport (F1-T6) — nunca
        # sai por um socket real, mesmo em producao.
        mcp_http = build_http_client(
            mounts={_INTERNAL_MCP_HOST: httpx.ASGITransport(app=internal_app)}
        )
        app.state.mcp_http = mcp_http
        app.state.mcp_outbound_http = outbound_http
        catalog = {**_first_party_catalog(resolved_settings), **resolved_settings.mcp_servers}
        app.state.mcp_host = McpHost(
            catalog=catalog,
            token_store=TokenStore(client),
            http=mcp_http,
            redirect_uri=resolved_settings.mcp_redirect_uri,
        )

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
    app.include_router(mcp_router)
    app.include_router(integrations_router)
    return app


app = create_app()
