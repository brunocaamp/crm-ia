"""🔒 Isolamento por tenant do server MCP de metricas (F2-T10).

O que este arquivo mede e a fronteira do lado do AI service: o tenant chega
SEMPRE do header que o `dispatch.py` extrai (`X-Tenant-Id`), viaja como header
no salto interno, e NAO existe caminho pelo qual um argumento de tool influencie
esse valor. A camada dura (RLS no Postgres) e provada no e2e do apps/api
(`test/internal-metrics.e2e-spec.ts`); aqui o upstream e um apps/api falso que
responde numero diferente por tenant — se o header vazasse ou fosse
sobrescrivel, o numero errado apareceria.

O caminho exercitado e o REAL: McpHost -> ASGITransport -> dispatch JSON-RPC ->
handler da tool, nao a chamada direta do handler.
"""

import json

import fakeredis.aioredis
import httpx
import pytest

from ai.mcp.catalog import McpServerConfig
from ai.mcp.host import McpHost
from ai.mcp.tokens import TokenStore
from ai.mcp_servers.app import METRICS_PATH, build_internal_mcp_app
from ai.mcp_servers.credentials import CredentialStore
from ai.mcp_servers.dispatch import ToolExecutionError
from ai.mcp_servers.metrics import build_tools

pytestmark = pytest.mark.anyio

TENANT_A = "tenant-aaaa"
TENANT_B = "tenant-bbbb"
STATIC_TOKEN = "iso-static-token"
INTERNAL_TOKEN = "iso-internal-token"
API_BASE = "http://api.internal"
INTERNAL_MCP_HOST = "http://mcp-internal.local"

# Numero por tenant: A gastou 100, B gastou 999. Qualquer troca aparece.
SPEND_BY_TENANT = {TENANT_A: 100.0, TENANT_B: 999.0}


def _upstream(captured: list[httpx.Request]):
    def handler(request: httpx.Request) -> httpx.Response:
        captured.append(request)
        tenant = request.headers.get("x-tenant-id")
        if request.headers.get("x-internal-token") != INTERNAL_TOKEN:
            return httpx.Response(401, json={"message": "token de servico invalido"})
        if tenant not in SPEND_BY_TENANT:
            # Espelha o apps/api: sem tenant conhecido nao ha o que devolver.
            return httpx.Response(400, json={"message": "header X-Tenant-Id e obrigatorio"})
        value = SPEND_BY_TENANT[tenant]
        return httpx.Response(
            200,
            json={
                "metric": {"id": "spend", "label": "Investimento", "unit": "currency"},
                "bucket": "day",
                "from": "2026-06-01T00:00:00.000Z",
                "to": "2026-06-02T00:00:00.000Z",
                "points": [{"ts": "2026-06-01T00:00:00.000Z", "value": value}],
                "total": {"value": value, "components": {"spend": value}, "sources": ["meta_ads"]},
                "warnings": [],
            },
        )

    return handler


def _tools(captured: list[httpx.Request]) -> dict:
    http = httpx.AsyncClient(transport=httpx.MockTransport(_upstream(captured)))
    return {
        tool.name: tool
        for tool in build_tools(http=http, api_base_url=API_BASE, internal_token=INTERNAL_TOKEN)
    }


async def test_each_tenant_reads_only_its_own_number() -> None:
    captured: list[httpx.Request] = []
    tools = _tools(captured)

    result_a = json.loads(
        await tools["get_metric_timeseries"].handler(TENANT_A, {"metric": "spend"})
    )
    result_b = json.loads(
        await tools["get_metric_timeseries"].handler(TENANT_B, {"metric": "spend"})
    )

    assert result_a["total"]["value"] == 100.0
    assert result_b["total"]["value"] == 999.0
    assert [request.headers["x-tenant-id"] for request in captured] == [TENANT_A, TENANT_B]


async def test_a_tenant_id_in_the_arguments_is_ignored() -> None:
    # 🔒 O caso do modelo alucinado (ou de uma injecao em conteudo de ferramenta,
    # que o CLAUDE.md trata como DADO nao-confiavel): mandar tenant no argumento
    # nao muda o header, porque nenhum handler le esse campo.
    captured: list[httpx.Request] = []
    tools = _tools(captured)

    result = json.loads(
        await tools["get_metric_timeseries"].handler(
            TENANT_A,
            {"metric": "spend", "tenant_id": TENANT_B, "tenantId": TENANT_B, "filters": {}},
        )
    )

    assert captured[0].headers["x-tenant-id"] == TENANT_A
    assert result["total"]["value"] == 100.0
    assert TENANT_B not in captured[0].content.decode()


async def test_every_tool_forwards_the_caller_tenant() -> None:
    # Nao basta a timeseries: qualquer tool que esqueca o header viraria um
    # buraco. Vale para as cinco.
    for name, arguments in (
        ("get_metric_timeseries", {"metric": "spend"}),
        ("breakdown_by_dimension", {"metric": "spend", "dimension": "campaign_id"}),
        ("compare_periods", {"metric": "spend"}),
        ("list_campaigns", {}),
        ("get_metric_definition", {}),
    ):
        captured: list[httpx.Request] = []
        tools = _tools(captured)
        await tools[name].handler(TENANT_A, arguments)
        assert captured, name
        assert captured[0].headers["x-tenant-id"] == TENANT_A, name
        assert captured[0].headers["x-internal-token"] == INTERNAL_TOKEN, name


async def test_empty_tenant_never_reaches_the_api_as_a_wildcard() -> None:
    # Tenant vazio tem que falhar FECHADO. O `dispatch.py` ja recusa antes
    # (tools/call sem X-Tenant-Id), e o apps/api recusa de novo — as duas
    # pontas, porque o isolamento nunca depende de uma checagem so.
    captured: list[httpx.Request] = []
    tools = _tools(captured)
    with pytest.raises(ToolExecutionError):
        await tools["get_metric_timeseries"].handler("", {"metric": "spend"})


async def _host_with_fake_api(captured: list[httpx.Request]) -> McpHost:
    """McpHost montado como em producao: catalogo `static` + ASGITransport para
    o app interno (dispatcher JSON-RPC real). So o salto para o apps/api e
    mockado."""
    redis_client = fakeredis.aioredis.FakeRedis(decode_responses=True)
    outbound = httpx.AsyncClient(transport=httpx.MockTransport(_upstream(captured)))
    internal_app = build_internal_mcp_app(
        redis_client=redis_client,
        outbound_http=outbound,
        api_base_url=API_BASE,
        internal_service_token=INTERNAL_TOKEN,
        static_token=STATIC_TOKEN,
        credentials=CredentialStore(redis_client),
    )
    url = f"{INTERNAL_MCP_HOST}{METRICS_PATH}"
    return McpHost(
        catalog={
            "metrics": McpServerConfig(
                id="metrics",
                url=url,
                client_id="internal",
                resource=url,
                auth_mode="static",
                static_token=STATIC_TOKEN,
            )
        },
        token_store=TokenStore(redis_client),
        http=httpx.AsyncClient(mounts={INTERNAL_MCP_HOST: httpx.ASGITransport(app=internal_app)}),
        redirect_uri=None,
    )


async def test_isolation_holds_through_the_real_mcp_path() -> None:
    # Ponta a ponta pelo dispatcher: o header X-Tenant-Id que o McpHost envia
    # e o mesmo que sai no salto interno, para cada tenant.
    captured: list[httpx.Request] = []
    host = await _host_with_fake_api(captured)

    result_a = await host.call_tool(
        tenant_id=TENANT_A,
        server_id="metrics",
        name="get_metric_timeseries",
        arguments={"metric": "spend", "tenant_id": TENANT_B},
    )
    result_b = await host.call_tool(
        tenant_id=TENANT_B,
        server_id="metrics",
        name="get_metric_timeseries",
        arguments={"metric": "spend"},
    )

    assert "100.0" in json.dumps(result_a)
    assert "999.0" in json.dumps(result_b)
    assert "999.0" not in json.dumps(result_a)
    assert [request.headers["x-tenant-id"] for request in captured] == [TENANT_A, TENANT_B]
