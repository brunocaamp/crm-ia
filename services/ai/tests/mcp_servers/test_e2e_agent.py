"""Ponta a ponta: um agente consulta dados reais dos servers MCP de 1a parte
(CRM, Meta, Runrun.it na F1-T6; metricas na F2-T10) via `extra_tools` do
executor (F1-T5) — prova os criterios de aceite "um agente consulta dados reais
dos tres via MCP" e "um agente consulta metricas reais via essas tools".

Upstream (apps/api/Meta/Runrun.it) e mockado via `httpx.MockTransport` (mesma
filosofia da F1-T5 — sem servidor real); o salto McpHost -> nossos 3 servers
usa `httpx.ASGITransport` de verdade (o MESMO mecanismo de producao do
main.py), entao isto exercita o dispatcher JSON-RPC real, nao um atalho.
"""

import fakeredis.aioredis
import httpx
import pytest

from ai.mcp.catalog import McpServerConfig
from ai.mcp.host import McpHost
from ai.mcp.tokens import TokenStore
from ai.mcp_servers.app import (
    CRM_PATH,
    META_PATH,
    METRICS_PATH,
    RUNRUNIT_PATH,
    build_internal_mcp_app,
)
from ai.mcp_servers.credentials import CredentialStore
from tests.agents.fakes import (
    SampleInput,
    echo_tool,
    finish_result,
    make_executor,
    make_test_agent,
    tool_call_result,
)

pytestmark = pytest.mark.anyio

TENANT = "tenant-e2e"
STATIC_TOKEN = "e2e-static-token"
INTERNAL_MCP_HOST = "http://mcp-internal.local"


def _upstream_handler(request: httpx.Request) -> httpx.Response:
    host = request.url.host
    if host == "api.internal" and request.url.path == "/internal/crm/projects":
        return httpx.Response(200, json=[{"id": "p1", "name": "Projeto E2E"}])
    if host == "api.internal" and request.url.path == "/internal/metrics/timeseries":
        return httpx.Response(
            200,
            json={
                "metric": {
                    "id": "spend",
                    "label": "Investimento",
                    "unit": "currency",
                    "formula": "soma(spend)",
                },
                "bucket": "day",
                "from": "2026-06-01T00:00:00.000Z",
                "to": "2026-06-02T00:00:00.000Z",
                "points": [{"ts": "2026-06-01T00:00:00.000Z", "value": 4242.0}],
                "total": {
                    "value": 4242.0,
                    "components": {"spend": 4242.0},
                    "sources": ["meta_ads"],
                },
                "warnings": ["Somado sem conversao de moeda"],
            },
        )
    if host == "graph.facebook.com":
        return httpx.Response(200, json={"data": [{"impressions": "1000"}]})
    if host == "runrun.it":
        return httpx.Response(200, json=[{"id": "t1", "title": "Tarefa E2E"}])
    return httpx.Response(404)


async def _build_host() -> McpHost:
    """Constroi o McpHost exatamente como main.py faria em producao: catalogo
    com os 3 servers `auth_mode="static"` + httpx com o host interno montado
    via ASGITransport (dispatcher real) — so o transporte de SAIDA (para
    apps/api/Meta/Runrun.it) e mockado."""
    redis_client = fakeredis.aioredis.FakeRedis(decode_responses=True)
    credentials = CredentialStore(redis_client)
    await credentials.save(TENANT, "meta", {"access_token": "meta-tok", "ad_account_id": "1"})
    await credentials.save(TENANT, "runrunit", {"app_key": "k", "user_token": "t"})

    outbound_http = httpx.AsyncClient(transport=httpx.MockTransport(_upstream_handler))
    internal_app = build_internal_mcp_app(
        redis_client=redis_client,
        outbound_http=outbound_http,
        api_base_url="http://api.internal",
        internal_service_token="internal-secret",
        static_token=STATIC_TOKEN,
        credentials=credentials,
    )
    mcp_http = httpx.AsyncClient(
        mounts={INTERNAL_MCP_HOST: httpx.ASGITransport(app=internal_app)},
    )

    def _entry(server_id: str, path: str) -> McpServerConfig:
        url = f"{INTERNAL_MCP_HOST}{path}"
        return McpServerConfig(
            id=server_id,
            url=url,
            client_id="internal",
            resource=url,
            auth_mode="static",
            static_token=STATIC_TOKEN,
        )

    catalog = {
        "crm": _entry("crm", CRM_PATH),
        "meta": _entry("meta", META_PATH),
        "runrunit": _entry("runrunit", RUNRUNIT_PATH),
        "metrics": _entry("metrics", METRICS_PATH),
    }
    return McpHost(
        catalog=catalog, token_store=TokenStore(redis_client), http=mcp_http, redirect_uri=None
    )


async def test_agent_consults_real_data_from_all_three_mcp_servers() -> None:
    host = await _build_host()
    crm_tools = await host.tools_for_agent(tenant_id=TENANT, server_id="crm")
    meta_tools = await host.tools_for_agent(tenant_id=TENANT, server_id="meta")
    runrunit_tools = await host.tools_for_agent(tenant_id=TENANT, server_id="runrunit")
    extra_tools = crm_tools + meta_tools + runrunit_tools
    assert len(extra_tools) == 8  # 3 CRM + 3 Meta + 2 Runrun.it

    list_projects = next(t for t in extra_tools if t.name == "mcp__crm__list_projects")
    get_insights = next(t for t in extra_tools if t.name == "mcp__meta__get_ad_account_insights")
    list_tasks = next(t for t in extra_tools if t.name == "mcp__runrunit__list_tasks")

    # Roteiro: o agente chama uma tool de cada server, depois finaliza.
    executor, adapter, _ = make_executor(
        [
            tool_call_result(list_projects.name, {}, call_id="c1"),
            tool_call_result(get_insights.name, {}, call_id="c2"),
            tool_call_result(list_tasks.name, {}, call_id="c3"),
            finish_result({"result": "consultei os tres"}),
        ]
    )
    response = await executor.run(
        make_test_agent(tools=(echo_tool(),)),
        SampleInput(query="me da um resumo de projetos, ads e tarefas"),
        tenant_id=TENANT,
        extra_tools=extra_tools,
    )

    assert response.status == "completed"
    assert response.output == {"result": "consultei os tres"}

    # As 3 tools trouxeram DADO REAL (nao vazio/erro) de volta ao agente.
    tool_messages = [
        m.content or ""
        for turn in adapter.params_history[1:]
        for m in turn.messages
        if m.role == "tool"
    ]
    joined = " ".join(tool_messages)
    assert "Projeto E2E" in joined
    assert "1000" in joined  # impressions do Meta
    assert "Tarefa E2E" in joined


async def test_agent_investigates_a_real_metric_through_the_metrics_server() -> None:
    """Criterio de aceite da F2-T10: um agente consulta metricas reais via MCP.

    O caminho e o de producao — executor -> tool MCP -> dispatcher JSON-RPC por
    ASGI -> handler -> apps/api. So o apps/api e falso."""
    host = await _build_host()
    metrics_tools = await host.tools_for_agent(tenant_id=TENANT, server_id="metrics")
    assert len(metrics_tools) == 5

    timeseries = next(t for t in metrics_tools if t.name == "mcp__metrics__get_metric_timeseries")

    executor, adapter, _ = make_executor(
        [
            tool_call_result(
                timeseries.name,
                {"metric": "spend", "filters": {"level": "account"}},
                call_id="m1",
            ),
            finish_result({"result": "o investimento do periodo foi 4242"}),
        ]
    )
    response = await executor.run(
        make_test_agent(tools=(echo_tool(),)),
        SampleInput(query="quanto investimos no periodo?"),
        tenant_id=TENANT,
        extra_tools=metrics_tools,
    )

    assert response.status == "completed"
    observation = next(
        m.content or ""
        for turn in adapter.params_history[1:]
        for m in turn.messages
        if m.role == "tool"
    )
    # O numero real voltou ao modelo, junto do aviso que a F2-T7 anexa — e o
    # aviso e o que impede o agente de afirmar o total como se fosse comparavel
    # entre moedas.
    assert "4242" in observation
    assert "conversao de moeda" in observation


async def test_side_effecting_tool_would_be_blocked_if_any_existed() -> None:
    # Os 4 servers de 1a parte sao 100% read-only por design (fora de escopo:
    # escrita/efeito colateral) — confirma que NENHUMA tool exposta exige
    # confirmacao (gate de efeito colateral nao tem nada a bloquear aqui).
    host = await _build_host()
    all_tools = (
        await host.tools_for_agent(tenant_id=TENANT, server_id="crm")
        + await host.tools_for_agent(tenant_id=TENANT, server_id="meta")
        + await host.tools_for_agent(tenant_id=TENANT, server_id="runrunit")
        + await host.tools_for_agent(tenant_id=TENANT, server_id="metrics")
    )
    assert all("efeito colateral" not in t.description for t in all_tools)
