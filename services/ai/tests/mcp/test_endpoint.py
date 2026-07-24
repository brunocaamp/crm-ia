"""Endpoints do MCP Host (F1-T5): fluxo OAuth completo via HTTP + gate humano."""

from urllib.parse import parse_qs, urlparse

import fakeredis.aioredis
from fastapi.testclient import TestClient

from ai.gateway.breaker import CircuitBreaker
from ai.gateway.costs import CostTracker
from ai.gateway.service import GatewayService
from ai.main import create_app
from ai.mcp.host import McpHost
from ai.mcp.tokens import TokenStore
from tests.gateway.fakes import make_settings
from tests.mcp.fakes import (
    READ_TOOL,
    REDIRECT_URI,
    SERVER_ID,
    TENANT_A,
    WRITE_TOOL,
    FakeBackend,
    make_http,
    server_config,
)

HEADERS = {"X-Tenant-Id": TENANT_A}


def _app(backend: FakeBackend) -> TestClient:
    server = server_config()
    settings = make_settings()
    redis_client = fakeredis.aioredis.FakeRedis(decode_responses=True)
    # Gateway vazio injetado: os testes de MCP nao exercem o gateway (evita
    # construir adapters reais).
    gateway = GatewayService(
        {}, CircuitBreaker(redis_client), CostTracker(redis_client, settings), settings
    )
    host = McpHost(
        catalog={server.id: server},
        token_store=TokenStore(redis_client),
        http=make_http(backend),
        redirect_uri=REDIRECT_URI,
    )
    app = create_app(settings=settings, redis_client=redis_client, gateway=gateway, mcp_host=host)
    return TestClient(app)


def _authorize(client: TestClient) -> None:
    """Faz o dance authorize→callback p/ deixar um token gravado do tenant."""
    url = client.post(f"/v1/mcp/servers/{SERVER_ID}/authorize", headers=HEADERS).json()[
        "authorization_url"
    ]
    state = parse_qs(urlparse(url).query)["state"][0]
    resp = client.get("/v1/mcp/oauth/callback", params={"state": state, "code": "auth-code"})
    assert resp.status_code == 200


def test_list_servers_requires_tenant() -> None:
    client = _app(FakeBackend())
    assert client.get("/v1/mcp/servers").status_code == 400
    data = client.get("/v1/mcp/servers", headers=HEADERS).json()["data"]
    assert data[0]["id"] == SERVER_ID
    assert data[0]["authorized"] is False


def test_authorize_returns_url_with_pkce_and_resource() -> None:
    client = _app(FakeBackend())
    resp = client.post(f"/v1/mcp/servers/{SERVER_ID}/authorize", headers=HEADERS)
    assert resp.status_code == 200
    query = parse_qs(urlparse(resp.json()["authorization_url"]).query)
    assert query["code_challenge_method"] == ["S256"]
    assert query["resource"] == [server_config().resource]


def test_full_oauth_flow_then_authorized() -> None:
    client = _app(FakeBackend())
    _authorize(client)
    servers = client.get("/v1/mcp/servers", headers=HEADERS).json()["data"]
    assert servers[0]["authorized"] is True


def test_callback_unknown_state_is_400() -> None:
    client = _app(FakeBackend())
    resp = client.get("/v1/mcp/oauth/callback", params={"state": "x", "code": "y"})
    assert resp.status_code == 400
    assert resp.json()["error"]["code"] == "mcp_oauth_error"


def test_callback_denied_is_400() -> None:
    client = _app(FakeBackend())
    resp = client.get("/v1/mcp/oauth/callback", params={"error": "access_denied", "state": "s"})
    assert resp.status_code == 400
    assert resp.json()["error"]["code"] == "oauth_denied"


def test_list_tools_unauthorized_is_401() -> None:
    client = _app(FakeBackend())
    resp = client.get(f"/v1/mcp/servers/{SERVER_ID}/tools", headers=HEADERS)
    assert resp.status_code == 401
    assert resp.json()["error"]["code"] == "mcp_not_authorized"


def test_list_tools_after_auth_marks_confirmation() -> None:
    client = _app(FakeBackend(tools=[READ_TOOL, WRITE_TOOL]))
    _authorize(client)
    data = client.get(f"/v1/mcp/servers/{SERVER_ID}/tools", headers=HEADERS).json()["data"]
    by_tool = {t["server_tool"]: t for t in data}
    assert by_tool["search"]["name"] == "mcp__demo__search"
    assert by_tool["search"]["requires_confirmation"] is False
    assert by_tool["create_issue"]["requires_confirmation"] is True


def test_human_call_read_only_executes() -> None:
    client = _app(FakeBackend(tools=[READ_TOOL]))
    _authorize(client)
    resp = client.post(
        f"/v1/mcp/servers/{SERVER_ID}/tools/search/call",
        headers=HEADERS,
        json={"arguments": {"q": "x"}},
    )
    assert resp.status_code == 200
    assert resp.json()["result"]["content"][0]["text"] == "resultado ok"


def test_human_call_side_effect_requires_confirm() -> None:
    client = _app(FakeBackend(tools=[WRITE_TOOL]))
    _authorize(client)
    without = client.post(
        f"/v1/mcp/servers/{SERVER_ID}/tools/create_issue/call",
        headers=HEADERS,
        json={"arguments": {"title": "t"}},
    )
    assert without.status_code == 409
    assert without.json()["error"]["code"] == "confirmation_required"

    with_confirm = client.post(
        f"/v1/mcp/servers/{SERVER_ID}/tools/create_issue/call",
        headers=HEADERS,
        json={"arguments": {"title": "t"}, "confirm": True},
    )
    assert with_confirm.status_code == 200


def test_deauthorize_revokes_token() -> None:
    client = _app(FakeBackend())
    _authorize(client)
    assert client.get("/v1/mcp/servers", headers=HEADERS).json()["data"][0]["authorized"] is True

    resp = client.delete(f"/v1/mcp/servers/{SERVER_ID}/authorization", headers=HEADERS)
    assert resp.status_code == 200
    assert resp.json()["status"] == "revoked"
    assert client.get("/v1/mcp/servers", headers=HEADERS).json()["data"][0]["authorized"] is False


def test_human_call_unknown_tool_is_404() -> None:
    client = _app(FakeBackend(tools=[READ_TOOL]))
    _authorize(client)
    resp = client.post(
        f"/v1/mcp/servers/{SERVER_ID}/tools/inexistente/call",
        headers=HEADERS,
        json={"arguments": {}},
    )
    assert resp.status_code == 404
    assert resp.json()["error"]["code"] == "tool_not_found"
