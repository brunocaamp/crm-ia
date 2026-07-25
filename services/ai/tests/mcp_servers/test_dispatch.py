"""Dispatcher JSON-RPC dos servers MCP de 1a parte (F1-T6).

Testado de ponta a ponta contra o proprio McpClient (F1-T5) via
`httpx.ASGITransport` — sem rede real, mesma filosofia dos fakes da F1-T5.
Prova compliance de wire protocol (schemas validos, erro de negocio nunca
crasheia) e o encaminhamento do header X-Tenant-Id.
"""

import httpx
import pytest
from fastapi import FastAPI

from ai.mcp.client import McpClient
from ai.mcp.errors import McpProtocolError, McpToolError
from ai.mcp_servers.dispatch import ServerTool, ToolExecutionError, build_dispatch_router

pytestmark = pytest.mark.anyio

STATIC_TOKEN = "test-static-token"


async def _echo_handler(tenant_id: str, arguments: dict) -> str:
    return f"tenant={tenant_id} q={arguments.get('q')}"


async def _boom_handler(tenant_id: str, arguments: dict) -> str:
    raise ToolExecutionError("credencial ausente para este tenant")


def _build_app() -> FastAPI:
    tools = (
        ServerTool(
            name="echo",
            description="devolve o tenant e o argumento recebido",
            input_schema={"type": "object", "properties": {"q": {"type": "string"}}},
            read_only=True,
            handler=_echo_handler,
        ),
        ServerTool(
            name="boom",
            description="sempre falha (testa erro de negocio)",
            input_schema={"type": "object"},
            read_only=True,
            handler=_boom_handler,
        ),
    )
    app = FastAPI()
    app.include_router(build_dispatch_router(path="/mcp", tools=tools, static_token=STATIC_TOKEN))
    return app


def _client(
    app: FastAPI, *, tenant_id: str | None = "tenant-1", token: str = STATIC_TOKEN
) -> McpClient:
    http = httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test")
    return McpClient(http, "http://test/mcp", token, tenant_id=tenant_id)


async def test_initialize_and_list_tools_schemas_valid() -> None:
    client = _client(_build_app())
    await client.initialize()
    tools = await client.list_tools()
    names = {t.name for t in tools}
    assert names == {"echo", "boom"}
    echo = next(t for t in tools if t.name == "echo")
    assert echo.read_only is True
    assert echo.input_schema["type"] == "object"
    assert echo.input_schema["properties"]["q"]["type"] == "string"


async def test_tools_call_forwards_tenant_and_arguments() -> None:
    client = _client(_build_app(), tenant_id="tenant-42")
    await client.initialize()
    result = await client.call_tool("echo", {"q": "ola"})
    assert result["content"][0]["text"] == "tenant=tenant-42 q=ola"


async def test_tool_business_error_becomes_mcp_tool_error_not_a_crash() -> None:
    client = _client(_build_app())
    await client.initialize()
    with pytest.raises(McpToolError, match="credencial ausente"):
        await client.call_tool("boom", {})


async def test_unknown_tool_is_a_tool_error_not_a_crash() -> None:
    client = _client(_build_app())
    await client.initialize()
    with pytest.raises(McpToolError, match="desconhecida"):
        await client.call_tool("nope", {})


async def test_wrong_bearer_is_rejected() -> None:
    client = _client(_build_app(), token="wrong-token")
    with pytest.raises(McpProtocolError):
        await client.initialize()


async def test_missing_tenant_header_is_a_tool_error() -> None:
    client = _client(_build_app(), tenant_id=None)
    await client.initialize()
    with pytest.raises(McpToolError, match="X-Tenant-Id"):
        await client.call_tool("echo", {"q": "x"})
