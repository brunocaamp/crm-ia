"""Ponta a ponta do agente `explain_metric` (F2-T11) — criterio de aceite.

O caminho e o de producao inteiro: `POST /v1/agents/explain_metric/run` ->
runtime resolve as tools MCP do tenant -> executor -> tool namespaced ->
dispatcher JSON-RPC por ASGI -> handler do server de metricas -> `apps/api`.
So duas coisas sao falsas: o `apps/api` (`httpx.MockTransport`) e o LLM
(`FakeAdapter` scriptado).

⚠️ Nota honesta: o script substitui o raciocinio do modelo. O que isto prova e
a MECANICA — o agente investiga com mais de uma ferramenta, os numeros que
chegam nele sao os do `apps/api`, a saida final e validada contra o
`output_schema` e a segunda pergunta identica nao recomputa. Que o texto da
explicacao seja bom depende do modelo e so se verifica com credencial real.
"""

import fakeredis.aioredis
import httpx
import pytest

from ai.agents.builtin.explain_metric import explain_metric_agent
from tests.agents.fakes import TENANT, finish_result, make_agent_client, make_metrics_mcp_host

pytestmark = pytest.mark.anyio

HEADERS = {"X-Tenant-Id": TENANT}
CURRENCY_WARNING = "Valores de moedas diferentes somados sem conversao"

# A variacao a explicar: CPA de 20 -> 32 (+60%) no mes, e uma unica campanha
# (a 123) respondendo por quase todo o gasto novo sem trazer mais lead.
COMPARE = {
    "metric": {"id": "cpa", "label": "Custo por aquisicao", "unit": "currency"},
    "current": {
        "from": "2026-06-01T00:00:00.000Z",
        "to": "2026-07-01T00:00:00.000Z",
        "value": 32.0,
        "components": {"spend": 1600.0, "actions": 50.0},
        "sources": ["meta_ads"],
    },
    "previous": {
        "from": "2026-05-01T00:00:00.000Z",
        "to": "2026-06-01T00:00:00.000Z",
        "value": 20.0,
        "components": {"spend": 900.0, "actions": 45.0},
        "sources": ["meta_ads"],
    },
    "delta": 12.0,
    "deltaPercent": 60.0,
    "warnings": [CURRENCY_WARNING],
}
CAMPAIGNS = {
    "metric": {"id": "cpa", "label": "Custo por aquisicao", "unit": "currency"},
    "dimension": "campaign_id",
    "from": "2026-06-01T00:00:00.000Z",
    "to": "2026-07-01T00:00:00.000Z",
    "rows": [
        {
            "key": "123",
            "value": 56.0,
            "components": {"spend": 1400.0, "actions": 25.0},
            "sources": ["meta_ads"],
        },
        {
            "key": "456",
            "value": 8.0,
            "components": {"spend": 200.0, "actions": 25.0},
            "sources": ["meta_ads"],
        },
    ],
    "total": {"value": 32.0, "components": {"spend": 1600.0, "actions": 50.0}},
    "warnings": [CURRENCY_WARNING],
}

EXPLANATION = {
    "summary": (
        "O CPA subiu de 20 para 32 (+60%). A campanha 123 concentrou o gasto novo "
        "(1400 de 1600) e trouxe apenas 25 leads, com CPA de 56."
    ),
    "factors": [
        {
            "dimension": "campaign_id",
            "entity": "123",
            "direction": "increase",
            "evidence": "spend 1400 e actions 25 no periodo, CPA 56 contra 8 da campanha 456",
        }
    ],
    "confidence": "high",
    "sources": ["meta_ads"],
    "caveats": [CURRENCY_WARNING],
}

INPUT = {
    "metric": "cpa",
    "period_from": "2026-06-01",
    "period_to": "2026-07-01",
    "project_id": "proj-1",
    "source": "meta_ads",
    "filters": {"level": "account", "action_type": "lead"},
    "current_value": 32.0,
    "previous_value": 20.0,
    "question": "por que o CPA subiu?",
}


# O `cpa` exige `action_type` fixado (regra da F2-T7): o `list_campaigns` e um
# preset que NAO repassa `filters`, entao ele leva 400 aqui — e o texto do erro
# e o que ensina o agente a usar o breakdown com filtro (F2-T10 ecoa 400 de
# proposito). E o caminho realista de uma investigacao de CPA.
ACTION_TYPE_ERROR = "cpa exige action_type fixado no filtro ou usado como breakdown"


def _make_upstream(calls: list[str], bodies: list[str] | None = None):
    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(f"{request.method} {request.url.path}")
        body = request.read().decode()
        if bodies is not None:
            bodies.append(body)
        if request.url.path == "/internal/metrics/compare":
            return httpx.Response(200, json=COMPARE)
        if request.url.path == "/internal/metrics/breakdown":
            if "action_type" not in body:
                return httpx.Response(400, json={"message": ACTION_TYPE_ERROR})
            return httpx.Response(200, json=CAMPAIGNS)
        return httpx.Response(404, json={"message": "rota inexistente"})

    return handler


def _script():
    from tests.agents.fakes import tool_call_result

    return [
        tool_call_result("mcp__metrics__compare_periods", {"metric": "cpa"}, call_id="c1"),
        tool_call_result("mcp__metrics__list_campaigns", {"metric": "cpa"}, call_id="c2"),
        tool_call_result(
            "mcp__metrics__breakdown_by_dimension",
            {"metric": "cpa", "dimension": "campaign_id", "filters": {"level": "campaign"}},
            call_id="c3",
        ),
        finish_result(EXPLANATION),
    ]


async def test_agent_explains_a_real_variation_citing_the_numbers_it_read() -> None:
    calls: list[str] = []
    client, adapter, _ = make_agent_client(
        _script(),
        agent=explain_metric_agent(),
        mcp_host=make_metrics_mcp_host(_make_upstream(calls)),
    )

    response = client.post("/v1/agents/explain_metric/run", json={"input": INPUT}, headers=HEADERS)

    assert response.status_code == 200
    data = response.json()
    assert data["status"] == "completed"
    assert data["output"] == EXPLANATION
    # mais de uma ferramenta no mesmo run (criterio do FUP-7)
    assert calls == [
        "POST /internal/metrics/compare",
        "POST /internal/metrics/breakdown",  # list_campaigns (leva 400)
        "POST /internal/metrics/breakdown",  # breakdown com o filtro certo
    ]

    # Os numeros chegaram ao modelo como DADO das ferramentas — nao foram
    # inventados pelo script nem vieram do input.
    observations = " ".join(
        m.content or ""
        for turn in adapter.params_history[1:]
        for m in turn.messages
        if m.role == "tool"
    )
    assert "32.0" in observations and "20.0" in observations  # compare_periods
    assert "123" in observations and "1400.0" in observations  # linhas do breakdown
    assert CURRENCY_WARNING in observations  # o aviso da F2-T7 viaja junto
    assert CURRENCY_WARNING in data["output"]["caveats"]  # e o agente repete
    # O 400 do apps/api volta ao agente COM a razao (F2-T10) — e o que faz ele
    # corrigir o argumento em vez de desistir.
    assert ACTION_TYPE_ERROR in observations


async def test_the_scope_of_the_request_is_forced_into_the_internal_call() -> None:
    bodies: list[str] = []
    client, _, _ = make_agent_client(
        _script(),
        agent=explain_metric_agent(),
        mcp_host=make_metrics_mcp_host(_make_upstream([], bodies)),
    )
    client.post("/v1/agents/explain_metric/run", json={"input": INPUT}, headers=HEADERS)

    # o modelo pediu so metrica/dimensao; projeto, fonte, janela e as dimensoes
    # do pedido vieram do escopo — ele nao teve como escolher outro recorte.
    compacted = [body.replace(" ", "") for body in bodies]
    assert all('"projectId":"proj-1"' in body for body in compacted)
    assert all('"source":"meta_ads"' in body for body in compacted)
    assert all('"from":"2026-06-01T00:00:00+00:00"' in body for body in compacted)
    # list_campaigns fixa o nivel de campanha por conta propria (preset F2-T10)
    assert '"level":"campaign"' in compacted[1]
    # ...e no breakdown o filtro do pedido sobrevive junto do nivel trocado
    assert '"action_type":"lead"' in compacted[2]
    assert '"level":"campaign"' in compacted[2]


async def test_the_same_question_twice_does_not_recompute() -> None:
    calls: list[str] = []
    shared_redis = fakeredis.aioredis.FakeRedis(decode_responses=True)
    client, adapter, _ = make_agent_client(
        _script(),
        agent=explain_metric_agent(),
        mcp_host=make_metrics_mcp_host(_make_upstream(calls)),
        redis_client=shared_redis,
    )

    first = client.post("/v1/agents/explain_metric/run", json={"input": INPUT}, headers=HEADERS)
    second = client.post("/v1/agents/explain_metric/run", json={"input": INPUT}, headers=HEADERS)

    assert first.json()["output"] == second.json()["output"]
    assert first.json()["cached"] is False
    assert second.json()["cached"] is True
    # nem LLM nem apps/api foram tocados de novo
    assert adapter.calls == 4
    assert len(calls) == 3


async def test_another_tenant_asking_the_same_question_gets_its_own_run() -> None:
    calls: list[str] = []
    shared_redis = fakeredis.aioredis.FakeRedis(decode_responses=True)
    client, adapter, _ = make_agent_client(
        _script() + _script(),
        agent=explain_metric_agent(),
        mcp_host=make_metrics_mcp_host(_make_upstream(calls)),
        redis_client=shared_redis,
    )

    client.post("/v1/agents/explain_metric/run", json={"input": INPUT}, headers=HEADERS)
    other = client.post(
        "/v1/agents/explain_metric/run",
        json={"input": INPUT},
        headers={"X-Tenant-Id": "outro-tenant"},
    )

    # 🔒 mesma pergunta, byte a byte — o cache do primeiro nao serve o segundo
    assert other.json()["cached"] is False
    assert adapter.calls == 8
