"""Modo de credencial estatica (F1-T6): servers de 1a parte sem OAuth real.

CRM/Meta/Runrun.it nao tem Authorization Server compativel com o cliente OAuth
hand-rolled da F1-T5 — o catalogo ganha `auth_mode="static"`: bearer fixo (nao
por-tenant) + tenant escopado via header X-Tenant-Id (nunca enviado a servers
OAuth de terceiros, ver `test_oauth_mode_never_sends_tenant_header`).
"""

import json

import httpx
import pytest

from ai.mcp.catalog import McpServerConfig, load_catalog
from ai.mcp.errors import McpOAuthError
from ai.mcp.host import McpHost
from ai.mcp.oauth import OAuthToken
from tests.mcp.fakes import TENANT_A, TENANT_B, FakeBackend, make_http, make_store, server_config

pytestmark = pytest.mark.anyio

STATIC_URL = "http://static.example.com/mcp"
STATIC_TOKEN = "static-secret-token"


def static_server(**overrides) -> McpServerConfig:
    base = {
        "id": "static-demo",
        "url": STATIC_URL,
        "client_id": "unused",
        "resource": STATIC_URL,
        "auth_mode": "static",
        "static_token": STATIC_TOKEN,
    }
    base.update(overrides)
    return McpServerConfig(**base)


def test_catalog_parses_static_auth_mode() -> None:
    raw = json.dumps(
        [
            {
                "id": "s1",
                "url": STATIC_URL,
                "client_id": "x",
                "auth_mode": "static",
                "static_token": "tok-1",
            }
        ]
    )
    catalog = load_catalog(raw)
    assert catalog["s1"].auth_mode == "static"
    assert catalog["s1"].static_token == "tok-1"


def test_catalog_rejects_static_without_token() -> None:
    raw = json.dumps([{"id": "s1", "url": STATIC_URL, "client_id": "x", "auth_mode": "static"}])
    with pytest.raises(ValueError, match="static_token"):
        load_catalog(raw)


def test_catalog_rejects_unknown_auth_mode() -> None:
    raw = json.dumps([{"id": "s1", "url": STATIC_URL, "client_id": "x", "auth_mode": "bogus"}])
    with pytest.raises(ValueError, match="auth_mode"):
        load_catalog(raw)


def test_static_token_never_appears_in_repr() -> None:
    server = static_server()
    assert STATIC_TOKEN not in repr(server)
    assert "***" in repr(server)


async def test_static_server_always_authorized_without_token_store_entry() -> None:
    store, _ = make_store()
    server = static_server()
    host = McpHost(
        catalog={server.id: server},
        token_store=store,
        http=make_http(FakeBackend()),
        redirect_uri=None,
    )
    assert await host.is_authorized(tenant_id=TENANT_A, server_id=server.id) is True
    assert await host.is_authorized(tenant_id=TENANT_B, server_id=server.id) is True


async def test_static_server_get_valid_token_returns_configured_token() -> None:
    store, _ = make_store()
    server = static_server()
    host = McpHost(
        catalog={server.id: server},
        token_store=store,
        http=make_http(FakeBackend()),
        redirect_uri=None,
    )
    access = await host.get_valid_token(tenant_id=TENANT_A, server_id=server.id)
    assert access == STATIC_TOKEN


async def test_static_server_begin_authorization_rejected() -> None:
    store, _ = make_store()
    server = static_server()
    host = McpHost(
        catalog={server.id: server},
        token_store=store,
        http=make_http(FakeBackend()),
        redirect_uri=None,
    )
    with pytest.raises(McpOAuthError, match="credencial estatica"):
        await host.begin_authorization(tenant_id=TENANT_A, server_id=server.id)


async def test_static_server_call_forwards_tenant_header() -> None:
    captured: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        captured.append(request)
        msg = json.loads(request.content)
        if msg.get("method") == "notifications/initialized":
            return httpx.Response(202)
        if msg.get("method") == "initialize":
            return httpx.Response(
                200,
                json={
                    "jsonrpc": "2.0",
                    "id": msg["id"],
                    "result": {"protocolVersion": "2025-06-18"},
                },
            )
        if msg.get("method") == "tools/list":
            return httpx.Response(
                200, json={"jsonrpc": "2.0", "id": msg["id"], "result": {"tools": []}}
            )
        return httpx.Response(200, json={"jsonrpc": "2.0", "id": msg["id"], "result": {}})

    store, _ = make_store()
    server = static_server()
    http = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    host = McpHost(catalog={server.id: server}, token_store=store, http=http, redirect_uri=None)

    await host.list_tools(tenant_id=TENANT_A, server_id=server.id)

    tool_call_requests = [
        r for r in captured if json.loads(r.content).get("method") != "notifications/initialized"
    ]
    assert all(
        r.headers.get("authorization") == f"Bearer {STATIC_TOKEN}" for r in tool_call_requests
    )
    assert all(r.headers.get("x-tenant-id") == TENANT_A for r in tool_call_requests)


async def test_oauth_mode_never_sends_tenant_header() -> None:
    """Regressao: servers auth_mode="oauth" (F1-T5, terceiros) NUNCA recebem
    X-Tenant-Id — vazaria o UUID do tenant para fora da nossa fronteira."""
    captured: list[httpx.Request] = []
    backend = FakeBackend()

    def handler(request: httpx.Request) -> httpx.Response:
        captured.append(request)
        return backend.handler(request)

    server = server_config()  # auth_mode default = "oauth"
    store, _ = make_store()
    await store.save_token(
        TENANT_A, server.id, OAuthToken("at", "Bearer", "rt", None, "read write")
    )
    http = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    host = McpHost(catalog={server.id: server}, token_store=store, http=http, redirect_uri=None)
    await host.list_tools(tenant_id=TENANT_A, server_id=server.id)

    assert all("x-tenant-id" not in r.headers for r in captured)
