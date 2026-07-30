"""Runtime do run (F2-T11): escopo herdado pelas tools + resolucao de tools MCP.

O que estes testes protegem: o modelo investiga DENTRO do recorte da pergunta.
Se um dia alguem trocar o `forced` por `default`, um agente que alucinar
`project_id` de outro projeto passaria a responder sobre ele — e o numero
pareceria certo.
"""

from typing import Any

import pytest
from pydantic import BaseModel, ConfigDict

from ai.agents.runtime import (
    ScopedAgentInput,
    bind_tools,
    failed_run,
    resolve_runtime_tools,
)
from ai.agents.tool import Tool
from tests.agents.fakes import make_test_agent

pytestmark = pytest.mark.anyio


class _AnyArgs(BaseModel):
    """Permissivo como o `_McpArgs` do McpHost: o schema real vem do server."""

    model_config = ConfigDict(extra="allow")


class _Scoped(ScopedAgentInput):
    project_id: str
    filters: dict[str, str] = {}

    def forced_tool_args(self) -> dict[str, Any]:
        return {"project_id": self.project_id, "source": "meta_ads"}

    def default_tool_args(self) -> dict[str, Any]:
        return {"from": "2026-06-01T00:00:00+00:00", "to": "2026-07-01T00:00:00+00:00"}

    def merged_tool_args(self) -> dict[str, dict[str, Any]]:
        return {"filters": dict(self.filters)}

    def scope_project_id(self) -> str | None:
        return self.project_id


def _spy_tool(seen: list[dict]) -> Tool:
    async def handler(params: BaseModel) -> dict:
        seen.append(params.model_dump())
        return {"ok": True}

    return Tool(
        name="mcp__metrics__get_metric_timeseries",
        description="qualquer",
        params_model=_AnyArgs,
        handler=handler,
        parameters_schema={
            "type": "object",
            "properties": {
                "metric": {"type": "string"},
                "from": {"type": "string"},
                "to": {"type": "string"},
                "project_id": {"type": "string"},
                "source": {"type": "string"},
                "filters": {"type": "object"},
            },
            "required": ["metric", "project_id"],
        },
    )


def _input(**kwargs) -> _Scoped:
    return _Scoped(project_id="proj-a", **kwargs)


async def test_forced_scope_reaches_the_tool_even_when_the_model_omits_it() -> None:
    seen: list[dict] = []
    [tool] = bind_tools((_spy_tool(seen),), _input())
    await tool.handler(_AnyArgs.model_validate({"metric": "spend"}))
    assert seen == [
        {
            "metric": "spend",
            "project_id": "proj-a",
            "source": "meta_ads",
            "from": "2026-06-01T00:00:00+00:00",
            "to": "2026-07-01T00:00:00+00:00",
        }
    ]  # sem `filters`: input sem dimensao fixada nao inventa um filtro vazio


async def test_model_cannot_widen_the_scope() -> None:
    seen: list[dict] = []
    [tool] = bind_tools((_spy_tool(seen),), _input())
    await tool.handler(
        _AnyArgs.model_validate(
            {"metric": "spend", "project_id": "projeto-de-outra-pessoa", "source": "gsc"}
        )
    )
    assert seen[0]["project_id"] == "proj-a"
    assert seen[0]["source"] == "meta_ads"


async def test_scope_fields_are_invisible_in_the_schema_the_model_sees() -> None:
    [tool] = bind_tools((_spy_tool([]),), _input())
    schema = tool.parameters_schema or {}
    assert "project_id" not in schema["properties"]
    assert "source" not in schema["properties"]
    assert schema["required"] == ["metric"]
    # a janela continua visivel: alargar o periodo e investigacao legitima
    assert "from" in schema["properties"]


async def test_window_is_a_default_the_model_can_widen() -> None:
    seen: list[dict] = []
    [tool] = bind_tools((_spy_tool(seen),), _input())
    await tool.handler(
        _AnyArgs.model_validate({"metric": "spend", "from": "2026-01-01T00:00:00+00:00"})
    )
    assert seen[0]["from"] == "2026-01-01T00:00:00+00:00"
    assert seen[0]["to"] == "2026-07-01T00:00:00+00:00"  # o que ele nao mexeu continua


async def test_filters_merge_per_key_so_the_model_can_change_the_level() -> None:
    seen: list[dict] = []
    [tool] = bind_tools((_spy_tool(seen),), _input(filters={"level": "account", "x": "1"}))
    await tool.handler(
        _AnyArgs.model_validate({"metric": "spend", "filters": {"level": "campaign"}})
    )
    # sem o merge por chave, a quebra por campanha voltaria vazia (level=account)
    # ou perderia o resto do contexto (level=campaign sozinho).
    assert seen[0]["filters"] == {"level": "campaign", "x": "1"}


async def test_input_without_scope_passes_tools_through_untouched() -> None:
    class _Plain(BaseModel):
        q: str

    original = _spy_tool([])
    assert bind_tools((original,), _Plain(q="oi")) == (original,)


async def test_resolve_runtime_tools_without_a_host_is_an_error_not_a_crash() -> None:
    agent = make_test_agent(tools=(), mcp_servers=("metrics",))
    with pytest.raises(RuntimeError):
        await resolve_runtime_tools(agent, tenant_id="t1", mcp_host=None)
    # quem chama converte em run limpo, nunca 500
    response = failed_run(agent, reason="tools_unavailable", error="x")
    assert response.status == "failed"
    assert response.reason == "tools_unavailable"
    assert response.usage.iterations == 0
