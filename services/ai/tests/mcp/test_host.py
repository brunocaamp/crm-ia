"""McpHost (F1-T5): refresh, classificacao, tools_for_agent, gate de efeito."""

import time

import pytest

from ai.agents.tool import ToolError
from ai.mcp.errors import McpNotAuthorizedError
from ai.mcp.oauth import OAuthToken
from tests.mcp.fakes import (
    READ_TOOL,
    SERVER_ID,
    TENANT_A,
    WRITE_TOOL,
    FakeBackend,
    make_host,
)

pytestmark = pytest.mark.anyio


def _tok(access: str, *, expires_at: float | None, refresh: str | None = "rt") -> OAuthToken:
    return OAuthToken(access, "Bearer", refresh, expires_at, "read")


async def test_get_valid_token_refreshes_when_expired() -> None:
    backend = FakeBackend()
    host, store, _ = make_host(backend)
    await store.save_token(TENANT_A, SERVER_ID, _tok("old", expires_at=time.time() - 10))

    access = await host.get_valid_token(tenant_id=TENANT_A, server_id=SERVER_ID)
    assert access == "access-refreshed"
    stored = await store.get_token(TENANT_A, SERVER_ID)
    assert stored is not None and stored.access_token == "access-refreshed"
    assert any(f.get("grant_type") == "refresh_token" for f in backend.token_requests)


async def test_expired_without_refresh_token_is_not_authorized() -> None:
    host, store, _ = make_host(FakeBackend())
    await store.save_token(
        TENANT_A, SERVER_ID, _tok("old", expires_at=time.time() - 10, refresh=None)
    )
    with pytest.raises(McpNotAuthorizedError):
        await host.get_valid_token(tenant_id=TENANT_A, server_id=SERVER_ID)


async def test_no_token_is_not_authorized() -> None:
    host, _, _ = make_host(FakeBackend())
    with pytest.raises(McpNotAuthorizedError):
        await host.get_valid_token(tenant_id=TENANT_A, server_id=SERVER_ID)


async def test_tools_for_agent_namespaces_and_uses_server_schema() -> None:
    backend = FakeBackend(tools=[READ_TOOL, WRITE_TOOL])
    host, store, _ = make_host(backend)
    await store.save_token(TENANT_A, SERVER_ID, _tok("at", expires_at=time.time() + 3600))

    tools = await host.tools_for_agent(tenant_id=TENANT_A, server_id=SERVER_ID)
    assert {t.name for t in tools} == {"mcp__demo__search", "mcp__demo__create_issue"}
    search = next(t for t in tools if t.name == "mcp__demo__search")
    # to_tool_def carrega o inputSchema vindo do server (parameters_schema).
    assert search.to_tool_def().function.parameters["properties"]["q"]["type"] == "string"
    # descricao marcada como dado nao-confiavel
    assert "nao-confiavel" in search.description


async def test_read_only_executes_side_effect_blocked() -> None:
    backend = FakeBackend(tools=[READ_TOOL, WRITE_TOOL])
    host, store, _ = make_host(backend)
    await store.save_token(TENANT_A, SERVER_ID, _tok("at", expires_at=time.time() + 3600))
    tools = {t.name: t for t in await host.tools_for_agent(tenant_id=TENANT_A, server_id=SERVER_ID)}

    read = tools["mcp__demo__search"]
    out = await read.handler(read.params_model(q="x"))
    assert out["content"][0]["text"] == "resultado ok"

    write = tools["mcp__demo__create_issue"]
    with pytest.raises(ToolError) as exc:
        await write.handler(write.params_model(title="t"))
    assert exc.value.type == "confirmation_required"
    # o efeito colateral (create_issue) NUNCA chegou ao server — so a search
    # read-only executou um tools/call.
    called = [r["params"]["name"] for r in backend.mcp_requests if r.get("method") == "tools/call"]
    assert "create_issue" not in called
    assert called == ["search"]


async def test_no_annotation_defaults_to_side_effecting() -> None:
    plain = {"name": "noann", "description": "sem hints", "inputSchema": {"type": "object"}}
    backend = FakeBackend(tools=[plain])
    host, store, _ = make_host(backend)
    await store.save_token(TENANT_A, SERVER_ID, _tok("at", expires_at=time.time() + 3600))
    (tool,) = await host.tools_for_agent(tenant_id=TENANT_A, server_id=SERVER_ID)

    with pytest.raises(ToolError) as exc:  # fail-safe: sem annotation => bloqueia
        await tool.handler(tool.params_model())
    assert exc.value.type == "confirmation_required"


async def test_server_not_in_catalog_raises() -> None:
    from ai.mcp.errors import McpError

    host, _, _ = make_host(FakeBackend())
    with pytest.raises(McpError):
        await host.begin_authorization(tenant_id=TENANT_A, server_id="inexistente")


async def test_deauthorize_removes_token() -> None:
    host, store, _ = make_host(FakeBackend())
    await store.save_token(TENANT_A, SERVER_ID, _tok("at", expires_at=time.time() + 3600))
    assert await host.is_authorized(tenant_id=TENANT_A, server_id=SERVER_ID) is True
    await host.deauthorize(tenant_id=TENANT_A, server_id=SERVER_ID)
    assert await host.is_authorized(tenant_id=TENANT_A, server_id=SERVER_ID) is False


async def test_tools_with_colliding_names_are_uniquified() -> None:
    # 'search-x' e 'search.x' sanitizam para o MESMO nome — o host uniquifica.
    a = {"name": "search-x", "description": "a", "inputSchema": {"type": "object"}}
    b = {"name": "search.x", "description": "b", "inputSchema": {"type": "object"}}
    backend = FakeBackend(tools=[a, b])
    host, store, _ = make_host(backend)
    await store.save_token(TENANT_A, SERVER_ID, _tok("at", expires_at=time.time() + 3600))
    tools = await host.tools_for_agent(tenant_id=TENANT_A, server_id=SERVER_ID)
    names = [t.name for t in tools]
    assert len(names) == len(set(names))  # sem duplicatas (nao quebra o executor)
