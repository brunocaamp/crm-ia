"""App ASGI dos servers MCP de 1a parte: CRM + Meta + Runrun.it (F1-T6) e
metricas (F2-T10).

Montado depois no `httpx.AsyncClient` do McpHost via `httpx.ASGITransport`
(`main.py`) — nunca ouve uma porta/socket real, nem em producao. Serve MCP de
verdade (JSON-RPC/Streamable HTTP via `dispatch.py`) sem o custo operacional de
4 servicos deployaveis a mais.
"""

import httpx
import redis.asyncio as redis
from fastapi import FastAPI

from ai.mcp_servers import crm, meta, metrics, runrunit
from ai.mcp_servers.credentials import CredentialStore
from ai.mcp_servers.dispatch import build_dispatch_router

CRM_PATH = "/crm/mcp"
META_PATH = "/meta/mcp"
RUNRUNIT_PATH = "/runrunit/mcp"
METRICS_PATH = "/metrics/mcp"


def build_internal_mcp_app(
    *,
    redis_client: redis.Redis,
    outbound_http: httpx.AsyncClient,
    api_base_url: str,
    internal_service_token: str,
    static_token: str,
    credentials: CredentialStore,
    cache_ttl_seconds: int = 300,
) -> FastAPI:
    """`outbound_http` fala com o MUNDO real (apps/api, Meta, Runrun.it) — um
    client SEPARADO do `mcp_http` do McpHost (que so fala com ESTE app, via
    ASGITransport). `static_token` autentica o McpHost aqui dentro.
    `credentials` e a MESMA instancia usada por `mcp_servers/router.py` no app
    principal — os 2 endpoints (colar credencial / consumir credencial)
    compartilham o mesmo Redis-backed store."""
    app = FastAPI(title="crm-ia internal MCP servers")
    app.include_router(
        build_dispatch_router(
            path=CRM_PATH,
            tools=crm.build_tools(
                http=outbound_http,
                api_base_url=api_base_url,
                internal_token=internal_service_token,
            ),
            static_token=static_token,
        )
    )
    app.include_router(
        build_dispatch_router(
            path=META_PATH,
            tools=meta.build_tools(
                http=outbound_http,
                redis_client=redis_client,
                credentials=credentials,
                cache_ttl_seconds=cache_ttl_seconds,
            ),
            static_token=static_token,
        )
    )
    app.include_router(
        build_dispatch_router(
            path=RUNRUNIT_PATH,
            tools=runrunit.build_tools(
                http=outbound_http,
                redis_client=redis_client,
                credentials=credentials,
                cache_ttl_seconds=cache_ttl_seconds,
            ),
            static_token=static_token,
        )
    )
    # Metricas (F2-T10): mesmo salto do CRM — endpoints internos do apps/api,
    # com o mesmo token de servico. Sem credencial externa e sem cache proprio.
    app.include_router(
        build_dispatch_router(
            path=METRICS_PATH,
            tools=metrics.build_tools(
                http=outbound_http,
                api_base_url=api_base_url,
                internal_token=internal_service_token,
            ),
            static_token=static_token,
        )
    )
    return app
