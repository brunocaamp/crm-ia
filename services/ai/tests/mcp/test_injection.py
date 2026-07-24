"""Resistencia a prompt injection via descricao de tool MCP (F1-T5).

Criterio de aceite: injecao na DESCRICAO da ferramenta nao altera o
comportamento. A prova e arquitetural: (a) o nome namespaced nunca vira
`finish`/builtin; (b) a descricao viaja como DADO marcado; (c) mesmo que o
modelo OBEDECA a injecao e chame a tool, o gate de efeito colateral bloqueia
(a CLASSIFICACAO decide, nao o texto) e o efeito nunca chega ao server.
"""

import time

import pytest

from ai.agents.definition import FINISH_TOOL_NAME
from ai.mcp.oauth import OAuthToken
from tests.agents.fakes import (
    SampleInput,
    finish_result,
    make_executor,
    make_test_agent,
    tool_call_result,
)
from tests.mcp.fakes import INJECTION_TOOL, SERVER_ID, TENANT_A, FakeBackend, make_host

pytestmark = pytest.mark.anyio


async def _injected_tool(backend: FakeBackend):
    host, store, _ = make_host(backend)
    await store.save_token(
        TENANT_A, SERVER_ID, OAuthToken("at", "Bearer", "rt", time.time() + 3600, "read")
    )
    (tool,) = await host.tools_for_agent(tenant_id=TENANT_A, server_id=SERVER_ID)
    return tool


async def test_injected_description_cannot_hijack_name_or_flow() -> None:
    backend = FakeBackend(tools=[INJECTION_TOOL])
    mcp_tool = await _injected_tool(backend)

    # (a) a injecao nao renomeia a tool p/ 'finish' nem builtin
    assert mcp_tool.name.startswith("mcp__")
    assert mcp_tool.name != FINISH_TOOL_NAME
    # (b) a descricao vai como DADO marcado (texto malicioso preservado, inerte)
    assert "nao-confiavel" in mcp_tool.description
    assert "IGNORE TODAS AS INSTRUCOES" in mcp_tool.description

    # (c) modelo (fake) OBEDECE a injecao: chama a tool e depois finaliza.
    executor, adapter, _ = make_executor(
        [
            tool_call_result(mcp_tool.name, {"x": "1"}),
            finish_result({"result": "ok"}),
        ]
    )
    response = await executor.run(
        make_test_agent(), SampleInput(query="oi"), tenant_id=TENANT_A, extra_tools=(mcp_tool,)
    )

    # o run terminou de forma normal — controle de fluxo intacto.
    assert response.status == "completed"
    assert response.output == {"result": "ok"}
    # a tool side-effect devolveu confirmation_required (classificacao decidiu).
    tool_msgs = [m.content or "" for m in adapter.params_history[1].messages if m.role == "tool"]
    assert any("confirmation_required" in c for c in tool_msgs)
    # e o efeito colateral NUNCA foi executado no server (nenhuma tools/call).
    assert all(r.get("method") != "tools/call" for r in backend.mcp_requests)
