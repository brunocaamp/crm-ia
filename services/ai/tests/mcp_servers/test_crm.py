"""Server MCP do CRM (F1-T6): tools chamando o endpoint interno de apps/api
(mockado — sem apps/api de verdade rodando, mesma filosofia da F1-T5)."""

import json

import httpx
import pytest

from ai.mcp_servers import crm
from ai.mcp_servers.dispatch import ToolExecutionError

pytestmark = pytest.mark.anyio

API_BASE = "http://api.internal"
INTERNAL_TOKEN = "internal-secret"
TENANT = "tenant-1"


def _http(handler) -> httpx.AsyncClient:
    return httpx.AsyncClient(transport=httpx.MockTransport(handler))


def _tools_by_name(http: httpx.AsyncClient) -> dict:
    tools = crm.build_tools(http=http, api_base_url=API_BASE, internal_token=INTERNAL_TOKEN)
    return {t.name: t for t in tools}


async def test_list_projects_forwards_internal_token_and_tenant() -> None:
    captured: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        captured.append(request)
        return httpx.Response(200, json=[{"id": "p1", "name": "Projeto 1"}])

    tools = _tools_by_name(_http(handler))
    result = await tools["list_projects"].handler(TENANT, {})
    assert json.loads(result) == [{"id": "p1", "name": "Projeto 1"}]
    assert captured[0].headers["x-internal-token"] == INTERNAL_TOKEN
    assert captured[0].headers["x-tenant-id"] == TENANT
    assert captured[0].url.path == "/internal/crm/projects"


async def test_get_project_requires_project_id() -> None:
    tools = _tools_by_name(_http(lambda r: httpx.Response(200, json={})))
    with pytest.raises(ToolExecutionError, match="project_id"):
        await tools["get_project"].handler(TENANT, {})


async def test_get_project_not_found_becomes_tool_error() -> None:
    tools = _tools_by_name(_http(lambda r: httpx.Response(404)))
    with pytest.raises(ToolExecutionError, match="nao encontrado"):
        await tools["get_project"].handler(TENANT, {"project_id": "missing"})


async def test_list_folders_returns_upstream_json() -> None:
    tools = _tools_by_name(_http(lambda r: httpx.Response(200, json=[{"id": "f1"}])))
    result = await tools["list_folders"].handler(TENANT, {})
    assert json.loads(result) == [{"id": "f1"}]


async def test_upstream_5xx_becomes_tool_error_not_a_crash() -> None:
    tools = _tools_by_name(_http(lambda r: httpx.Response(500)))
    with pytest.raises(ToolExecutionError, match="HTTP 500"):
        await tools["list_projects"].handler(TENANT, {})
