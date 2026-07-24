"""Cliente MCP Streamable HTTP (F1-T5): initialize/list/call, JSON e SSE."""

import pytest

from ai.agents.definition import FINISH_TOOL_NAME
from ai.mcp.client import McpClient, namespaced_tool_name
from ai.mcp.errors import McpToolError
from tests.mcp.fakes import MCP_URL, READ_TOOL, WRITE_TOOL, FakeBackend, make_http

pytestmark = pytest.mark.anyio


def test_namespaced_name_never_collides_with_finish() -> None:
    assert namespaced_tool_name("srv", FINISH_TOOL_NAME) != FINISH_TOOL_NAME
    assert namespaced_tool_name("srv", "finish").startswith("mcp__")
    # sanitiza caracteres perigosos (nada fora de [a-z0-9_-])
    assert namespaced_tool_name("A/B C", "x.y!z") == "mcp__a_b_c__x_y_z"
    # cabe no limite de 64 chars dos provedores mesmo com nomes enormes
    assert len(namespaced_tool_name("s" * 80, "t" * 80)) <= 64


async def test_initialize_and_list_tools_classifies() -> None:
    backend = FakeBackend(tools=[READ_TOOL, WRITE_TOOL])
    async with make_http(backend) as http:
        client = McpClient(http, MCP_URL, "at-1")
        await client.initialize()
        tools = await client.list_tools()
    by_name = {t.name: t for t in tools}
    assert set(by_name) == {"search", "create_issue"}
    assert by_name["search"].read_only is True
    assert by_name["create_issue"].read_only is False  # destructiveHint => nao read-only


async def test_initialize_reuses_session_id() -> None:
    backend = FakeBackend()
    async with make_http(backend) as http:
        client = McpClient(http, MCP_URL, "at-1")
        await client.initialize()
        await client.list_tools()
    # o session id devolvido no initialize foi ecoado nas requests seguintes.
    assert "sess-123" in backend.mcp_session_ids


async def test_list_tools_over_sse() -> None:
    backend = FakeBackend(tools=[READ_TOOL], sse=True)
    async with make_http(backend) as http:
        client = McpClient(http, MCP_URL, "at-1")
        await client.initialize()
        tools = await client.list_tools()
    assert [t.name for t in tools] == ["search"]


async def test_call_tool_returns_result() -> None:
    backend = FakeBackend()
    async with make_http(backend) as http:
        client = McpClient(http, MCP_URL, "at-1")
        await client.initialize()
        result = await client.call_tool("search", {"q": "x"})
    assert result["content"][0]["text"] == "resultado ok"
    # o bearer foi enviado ao server
    assert "Bearer at-1" in backend.mcp_bearers


async def test_call_tool_is_error_raises() -> None:
    backend = FakeBackend(tool_is_error=True)
    async with make_http(backend) as http:
        client = McpClient(http, MCP_URL, "at-1")
        await client.initialize()
        with pytest.raises(McpToolError):
            await client.call_tool("search", {"q": "x"})
