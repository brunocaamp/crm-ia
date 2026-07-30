"""Server MCP de metricas (F2-T10): as 5 tools sobre a camada semantica.

O apps/api e mockado (`httpx.MockTransport`) — mesma filosofia da F1-T5/T6. O
que ESTES testes provam e o lado do server MCP: schema de tool valido, corpo
correto no salto interno, projecao compacta da resposta e erro que volta como
DADO util ao agente. O isolamento por tenant tem arquivo proprio
(`test_metrics_isolation.py`) e o caminho ate o Postgres de verdade e coberto
pelo e2e do apps/api (`test/internal-metrics.e2e-spec.ts`).
"""

import json

import httpx
import pytest

from ai.mcp.client import namespaced_tool_name
from ai.mcp_servers import metrics
from ai.mcp_servers.dispatch import ToolExecutionError

pytestmark = pytest.mark.anyio

API_BASE = "http://api.internal"
INTERNAL_TOKEN = "internal-secret"
TENANT = "tenant-1"

# Resposta tipica do POST /internal/metrics/timeseries (F2-T7).
TIMESERIES_PAYLOAD = {
    "metric": {
        "id": "spend",
        "label": "Investimento",
        "unit": "currency",
        "formula": "soma(spend)",
        "note": "Somado sem conversao de moeda",
        "kind": "measure",
        "filterDimensions": ["level", "campaign_id"],
    },
    "bucket": "day",
    "from": "2026-06-01T00:00:00.000Z",
    "to": "2026-06-03T00:00:00.000Z",
    "points": [
        {
            "ts": "2026-06-01T00:00:00.000Z",
            "value": 100.0,
            "components": {"spend": 100.0},
            "sources": ["meta_ads"],
        },
        {
            "ts": "2026-06-02T00:00:00.000Z",
            "value": 150.0,
            "components": {"spend": 150.0},
            "sources": ["meta_ads"],
        },
    ],
    "total": {"value": 250.0, "components": {"spend": 250.0}, "sources": ["meta_ads"]},
    "warnings": ["Somado sem conversao de moeda"],
}

BREAKDOWN_PAYLOAD = {
    "metric": {
        "id": "spend",
        "label": "Investimento",
        "unit": "currency",
        "formula": "soma(spend)",
    },
    "dimension": "campaign_id",
    "from": "2026-06-01T00:00:00.000Z",
    "to": "2026-06-03T00:00:00.000Z",
    "rows": [
        {"key": "c1", "value": 200.0, "components": {"spend": 200.0}, "sources": ["meta_ads"]},
        {"key": "c2", "value": 50.0, "components": {"spend": 50.0}, "sources": ["google_ads"]},
    ],
    "total": {"value": 250.0, "components": {"spend": 250.0}, "sources": ["meta_ads"]},
    "warnings": [],
}

COMPARE_PAYLOAD = {
    "metric": {"id": "cpa", "label": "CPA / CPL", "unit": "currency", "formula": "spend / actions"},
    "current": {
        "from": "2026-06-01T00:00:00.000Z",
        "to": "2026-07-01T00:00:00.000Z",
        "value": 12.5,
        "components": {"spend": 250.0, "actions": 20.0},
        "sources": ["meta_ads"],
    },
    "previous": {
        "from": "2026-05-02T00:00:00.000Z",
        "to": "2026-06-01T00:00:00.000Z",
        "value": 10.0,
        "components": {"spend": 200.0, "actions": 20.0},
        "sources": ["meta_ads"],
    },
    "delta": 2.5,
    "deltaPercent": 25.0,
    "warnings": [],
}


def _http(handler) -> httpx.AsyncClient:
    return httpx.AsyncClient(transport=httpx.MockTransport(handler))


def _tools(handler) -> dict:
    built = metrics.build_tools(
        http=_http(handler), api_base_url=API_BASE, internal_token=INTERNAL_TOKEN
    )
    return {tool.name: tool for tool in built}


def _responder(payload: dict, status: int = 200):
    captured: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        captured.append(request)
        return httpx.Response(status, json=payload)

    return handler, captured


def _body(request: httpx.Request) -> dict:
    return json.loads(request.content.decode())


# ------------------------------------------------------------------- schemas


def _all_tools() -> tuple:
    return metrics.build_tools(
        http=_http(lambda r: httpx.Response(200, json={})),
        api_base_url=API_BASE,
        internal_token=INTERNAL_TOKEN,
    )


def test_the_five_tools_are_exposed() -> None:
    assert {tool.name for tool in _all_tools()} == {
        "get_metric_timeseries",
        "breakdown_by_dimension",
        "compare_periods",
        "list_campaigns",
        "get_metric_definition",
    }


def test_every_tool_schema_is_a_valid_object_schema() -> None:
    for tool in _all_tools():
        schema = tool.input_schema
        assert schema["type"] == "object", tool.name
        properties = schema.get("properties")
        assert isinstance(properties, dict) and properties, tool.name
        # `required` so pode citar chave declarada — schema que exige um campo
        # inexistente faz o modelo tentar adivinhar o nome dele.
        for required in schema.get("required", []):
            assert required in properties, f"{tool.name}: {required}"
        for name, prop in properties.items():
            assert prop.get("type"), f"{tool.name}.{name} sem type"


def test_every_tool_is_read_only() -> None:
    # 🔒 Criterio de aceite "nenhuma tool escreve": nenhuma marca side-effecting,
    # entao o gate da F1-T5 nao tem nada a bloquear (e nada roda sem confirmacao
    # porque nada tem efeito colateral).
    assert all(tool.read_only for tool in _all_tools())


def test_no_tool_accepts_a_tenant_argument() -> None:
    # 🔒 O tenant chega pelo header X-Tenant-Id (dispatch.py), nunca por
    # argumento — nem como campo opcional que um modelo pudesse preencher.
    for tool in _all_tools():
        for name in tool.input_schema["properties"]:
            assert "tenant" not in name.lower(), tool.name


def test_descriptions_are_complete_and_fit_the_client_limit() -> None:
    # O McpClient trunca descricao em 1024 chars: uma descricao maior chegaria
    # cortada no meio da frase ao agente.
    for tool in _all_tools():
        description = tool.description
        assert len(description) <= 1024, f"{tool.name}: {len(description)}"
        assert "Use para" in description, tool.name  # quando usar
        assert "NAO use" in description or "NAO consulta" in description, tool.name
        assert "Params" in description or "parametro" in description, tool.name
        assert "Erros" in description, tool.name
        assert "Somente leitura" in description, tool.name


def test_tool_names_fit_the_namespaced_limit() -> None:
    for tool in _all_tools():
        namespaced = namespaced_tool_name("metrics", tool.name)
        assert namespaced.endswith(tool.name), tool.name  # nao foi truncado
        assert len(namespaced) <= 64


# ------------------------------------------------------------- leitura correta


async def test_timeseries_posts_the_query_and_compacts_the_response() -> None:
    handler, captured = _responder(TIMESERIES_PAYLOAD)
    tools = _tools(handler)

    result = json.loads(
        await tools["get_metric_timeseries"].handler(
            TENANT,
            {
                "metric": "spend",
                "from": "2026-06-01",
                "to": "2026-06-03",
                "bucket": "day",
                "filters": {"level": "account"},
                "source": "meta_ads",
                "account_id": "act_1",
                "project_id": "11111111-1111-4111-8111-111111111111",
            },
        )
    )

    request = captured[0]
    assert request.url.path == "/internal/metrics/timeseries"
    assert request.method == "POST"
    assert request.headers["x-internal-token"] == INTERNAL_TOKEN
    assert request.headers["x-tenant-id"] == TENANT
    assert _body(request) == {
        "metric": "spend",
        "from": "2026-06-01T00:00:00+00:00",
        "to": "2026-06-03T00:00:00+00:00",
        "source": "meta_ads",
        "accountId": "act_1",
        "projectId": "11111111-1111-4111-8111-111111111111",
        "filters": {"level": "account"},
        "bucket": "day",
    }

    # Projecao compacta: o total mantem os componentes (o "Explain this metric"
    # vive deles), os pontos ficam so com {ts, value}.
    assert result["total"] == {
        "value": 250.0,
        "components": {"spend": 250.0},
        "sources": ["meta_ads"],
    }
    assert result["points"] == [
        {"ts": "2026-06-01T00:00:00.000Z", "value": 100.0},
        {"ts": "2026-06-02T00:00:00.000Z", "value": 150.0},
    ]
    assert result["metric"]["unit"] == "currency"
    assert result["warnings"] == ["Somado sem conversao de moeda"]


async def test_default_window_is_the_last_28_closed_days() -> None:
    handler, captured = _responder(TIMESERIES_PAYLOAD)
    tools = _tools(handler)

    await tools["get_metric_timeseries"].handler(TENANT, {"metric": "spend"})

    body = _body(captured[0])
    start = metrics._parse_instant(body["from"], "from")
    end = metrics._parse_instant(body["to"], "to")
    assert (end - start).days == metrics.DEFAULT_WINDOW_DAYS
    # Janela semiaberta em meia-noite UTC: o dia em curso fica de fora.
    assert (end.hour, end.minute, end.second) == (0, 0, 0)
    assert end == metrics._today_utc()


async def test_breakdown_sends_dimension_limit_and_order() -> None:
    handler, captured = _responder(BREAKDOWN_PAYLOAD)
    tools = _tools(handler)

    result = json.loads(
        await tools["breakdown_by_dimension"].handler(
            TENANT,
            {
                "metric": "position",
                "dimension": "query",
                "limit": 5,
                "order": "asc",
                "from": "2026-06-01",
                "to": "2026-06-03",
            },
        )
    )

    body = _body(captured[0])
    assert captured[0].url.path == "/internal/metrics/breakdown"
    assert body["dimension"] == "query"
    assert body["limit"] == 5
    assert body["order"] == "asc"
    # Linhas mantem componentes e origem: e o que explica um numero alto.
    assert result["rows"][0] == {
        "key": "c1",
        "value": 200.0,
        "components": {"spend": 200.0},
        "sources": ["meta_ads"],
    }


async def test_list_campaigns_pins_level_and_dimension_without_the_agent_asking() -> None:
    # 🔴 O ponto da tool: o agente nao precisa saber que campanha exige
    # `level=campaign` fixado (sem isso a linha da conta entra na soma).
    handler, captured = _responder(BREAKDOWN_PAYLOAD)
    tools = _tools(handler)

    await tools["list_campaigns"].handler(TENANT, {})

    body = _body(captured[0])
    assert body["metric"] == "spend"  # default
    assert body["dimension"] == "campaign_id"
    assert body["filters"] == {"level": "campaign"}


async def test_list_campaigns_accepts_another_metric_and_keeps_the_level() -> None:
    handler, captured = _responder(BREAKDOWN_PAYLOAD)
    tools = _tools(handler)

    await tools["list_campaigns"].handler(TENANT, {"metric": "clicks", "limit": 3})

    body = _body(captured[0])
    assert body["metric"] == "clicks"
    assert body["filters"] == {"level": "campaign"}
    assert body["limit"] == 3


async def test_list_campaigns_ignores_arguments_it_does_not_declare() -> None:
    # A tool faz exatamente o que o schema dela diz: `filters` nao esta
    # declarado aqui (quem quer filtro livre usa breakdown_by_dimension), entao
    # nao pode sobrescrever o level fixado nem entrar de carona no corpo.
    handler, captured = _responder(BREAKDOWN_PAYLOAD)
    tools = _tools(handler)

    await tools["list_campaigns"].handler(
        TENANT, {"filters": {"level": "account"}, "dimension": "query"}
    )

    body = _body(captured[0])
    assert body["filters"] == {"level": "campaign"}
    assert body["dimension"] == "campaign_id"


async def test_compare_derives_the_previous_window_when_not_given() -> None:
    handler, captured = _responder(COMPARE_PAYLOAD)
    tools = _tools(handler)

    result = json.loads(
        await tools["compare_periods"].handler(
            TENANT,
            {"metric": "cpa", "filters": {"level": "campaign", "action_type": "lead"}},
        )
    )

    # Sem `previous` no corpo: a janela anterior de MESMA duracao e derivada
    # pela API (comparar 30 dias com 28 inventaria uma queda).
    assert "previous" not in _body(captured[0])
    assert result["delta"] == 2.5
    assert result["deltaPercent"] == 25.0
    assert result["current"]["components"] == {"spend": 250.0, "actions": 20.0}


async def test_compare_forwards_an_explicit_previous_window() -> None:
    handler, captured = _responder(COMPARE_PAYLOAD)
    tools = _tools(handler)

    await tools["compare_periods"].handler(
        TENANT,
        {
            "metric": "spend",
            "from": "2026-06-01",
            "to": "2026-07-01",
            "previous_from": "2026-04-01",
            "previous_to": "2026-05-01",
            "filters": {"level": "account"},
        },
    )

    assert _body(captured[0])["previous"] == {
        "from": "2026-04-01T00:00:00+00:00",
        "to": "2026-05-01T00:00:00+00:00",
    }


async def test_definition_without_metric_returns_the_compact_catalog() -> None:
    payload = {
        "metrics": [
            {
                "id": "spend",
                "label": "Investimento",
                "unit": "currency",
                "kind": "measure",
                "available": True,
                "sources": ["meta_ads", "google_ads"],
                "requiresDimension": ["level"],
                "formula": "soma(spend)",
                "description": "…",
                "filterDimensions": ["level", "campaign_id"],
            }
        ]
    }
    handler, captured = _responder(payload)
    tools = _tools(handler)

    result = json.loads(await tools["get_metric_definition"].handler(TENANT, {}))

    assert captured[0].url.path == "/internal/metrics/catalog"
    assert captured[0].method == "GET"
    assert result["metrics"][0]["requiresDimension"] == ["level"]
    # O catalogo inteiro com descricao/formula de 20 metricas nao cabe no
    # contexto: a lista sai resumida, o detalhe vem por metrica.
    assert "description" not in result["metrics"][0]


async def test_definition_with_metric_returns_the_full_definition() -> None:
    payload = {"id": "cpa", "kind": "ratio", "formula": "spend / actions", "note": "CPL = ..."}
    handler, captured = _responder(payload)
    tools = _tools(handler)

    result = json.loads(await tools["get_metric_definition"].handler(TENANT, {"metric": "cpa"}))

    assert captured[0].url.path == "/internal/metrics/catalog/cpa"
    assert result == payload


# --------------------------------------------------------------------- erros


async def test_bad_request_message_reaches_the_agent() -> None:
    # 🔴 O texto do planQuery e o que faz o loop ReAct funcionar: o agente le
    # "exige action_type fixado", corrige o argumento e tenta de novo. Trocar
    # isso por "HTTP 400" transformaria uma correcao numa desistencia.
    message = "cpa exige action_type fixado no filtro ou usado como breakdown"
    handler, _ = _responder({"statusCode": 400, "message": message}, status=400)
    tools = _tools(handler)

    with pytest.raises(ToolExecutionError, match="action_type"):
        await tools["get_metric_timeseries"].handler(TENANT, {"metric": "cpa"})


async def test_validation_list_from_class_validator_is_joined() -> None:
    handler, _ = _responder(
        {"statusCode": 400, "message": ["metric must be a string", "from must be a Date"]},
        status=400,
    )
    tools = _tools(handler)

    with pytest.raises(ToolExecutionError, match="metric must be a string; from must be a Date"):
        await tools["get_metric_timeseries"].handler(TENANT, {"metric": "spend"})


async def test_unknown_metric_is_a_clear_tool_error() -> None:
    handler, _ = _responder({"statusCode": 404, "message": "Metrica desconhecida"}, status=404)
    tools = _tools(handler)

    with pytest.raises(ToolExecutionError, match="Metrica desconhecida"):
        await tools["get_metric_definition"].handler(TENANT, {"metric": "nao_existe"})


async def test_server_error_never_echoes_the_body() -> None:
    handler, _ = _responder({"message": "stack trace com detalhe interno"}, status=500)
    tools = _tools(handler)

    with pytest.raises(ToolExecutionError) as error:
        await tools["get_metric_timeseries"].handler(TENANT, {"metric": "spend"})
    assert error.value.message == "apps/api respondeu HTTP 500"


async def test_network_failure_becomes_a_tool_error_not_a_crash() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("recusou conexao")

    tools = _tools(handler)
    with pytest.raises(ToolExecutionError, match="falha de rede"):
        await tools["get_metric_timeseries"].handler(TENANT, {"metric": "spend"})


async def test_missing_metric_fails_before_calling_the_api() -> None:
    called: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        called.append(request)
        return httpx.Response(200, json=TIMESERIES_PAYLOAD)

    tools = _tools(handler)
    with pytest.raises(ToolExecutionError, match="'metric' e obrigatorio"):
        await tools["get_metric_timeseries"].handler(TENANT, {})
    assert called == []


async def test_missing_dimension_fails_before_calling_the_api() -> None:
    handler, captured = _responder(BREAKDOWN_PAYLOAD)
    tools = _tools(handler)
    with pytest.raises(ToolExecutionError, match="'dimension' e obrigatorio"):
        await tools["breakdown_by_dimension"].handler(TENANT, {"metric": "spend"})
    assert captured == []


async def test_inverted_window_is_rejected_locally() -> None:
    handler, captured = _responder(TIMESERIES_PAYLOAD)
    tools = _tools(handler)
    with pytest.raises(ToolExecutionError, match="periodo invalido"):
        await tools["get_metric_timeseries"].handler(
            TENANT, {"metric": "spend", "from": "2026-06-10", "to": "2026-06-01"}
        )
    assert captured == []


async def test_window_longer_than_the_cap_is_rejected_locally() -> None:
    handler, captured = _responder(TIMESERIES_PAYLOAD)
    tools = _tools(handler)
    with pytest.raises(ToolExecutionError, match="janela longa demais"):
        await tools["get_metric_timeseries"].handler(
            TENANT, {"metric": "spend", "from": "2020-01-01", "to": "2026-01-01"}
        )
    assert captured == []


async def test_garbage_date_says_what_a_valid_one_looks_like() -> None:
    handler, _ = _responder(TIMESERIES_PAYLOAD)
    tools = _tools(handler)
    with pytest.raises(ToolExecutionError, match="2026-06-01"):
        await tools["get_metric_timeseries"].handler(
            TENANT, {"metric": "spend", "from": "semana passada"}
        )


async def test_half_of_the_previous_window_is_rejected() -> None:
    handler, _ = _responder(COMPARE_PAYLOAD)
    tools = _tools(handler)
    with pytest.raises(ToolExecutionError, match="previous_from"):
        await tools["compare_periods"].handler(
            TENANT, {"metric": "spend", "previous_from": "2026-01-01"}
        )


async def test_non_object_filters_is_rejected() -> None:
    handler, _ = _responder(TIMESERIES_PAYLOAD)
    tools = _tools(handler)
    with pytest.raises(ToolExecutionError, match="'filters' deve ser um objeto"):
        await tools["get_metric_timeseries"].handler(
            TENANT, {"metric": "spend", "filters": "level=account"}
        )
