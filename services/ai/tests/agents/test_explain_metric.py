"""Agente `explain_metric` (F2-T11): contrato de I/O, guardrails e read-only."""

import httpx
import pytest
from pydantic import ValidationError

from ai.agents.builtin.explain_metric import (
    ExplainMetricInput,
    ExplainMetricOutput,
    explain_metric_agent,
)
from ai.agents.runtime import bind_tools, resolve_runtime_tools, run_agent
from tests.agents.fakes import (
    TENANT,
    finish_result,
    make_executor,
    make_metrics_mcp_host,
    tool_call_result,
)

pytestmark = pytest.mark.anyio

VALID_OUTPUT = {
    "summary": "O CPA subiu de R$ 20 para R$ 32 porque a campanha 123 dobrou o gasto.",
    "factors": [
        {
            "dimension": "campaign_id",
            "entity": "123",
            "direction": "increase",
            "evidence": "spend 500 -> 1000 com actions 25 -> 26",
        }
    ],
    "confidence": "high",
    "sources": ["meta_ads"],
    "caveats": ["Valores somados sem conversao de moeda"],
}


def _input(**kwargs) -> ExplainMetricInput:
    base = {
        "metric": "cpa",
        "period_from": "2026-06-01",
        "period_to": "2026-07-01",
        "project_id": "proj-1",
        "source": "meta_ads",
        "filters": {"level": "account", "action_type": "lead"},
        "current_value": 32.0,
        "previous_value": 20.0,
    }
    base.update(kwargs)
    return ExplainMetricInput(**base)  # type: ignore[arg-type]


def _upstream(request: httpx.Request) -> httpx.Response:
    return httpx.Response(200, json={"metric": {"id": "cpa"}, "warnings": []})


# ------------------------------------------------------------------ definicao


def test_agent_declares_the_metrics_server_and_no_static_tools() -> None:
    agent = explain_metric_agent()
    assert agent.name == "explain_metric"
    # Zero tools proprias: ler metrica e trabalho da F2-T10, nao deste agente.
    assert agent.tools == ()
    assert agent.mcp_servers == ("metrics",)
    assert agent.cache_ttl_seconds == 900


def test_guardrails_are_present_and_the_cap_is_per_explanation() -> None:
    limits = explain_metric_agent(cost_cap_usd=0.07).limits
    assert limits.cost_cap_usd == 0.07
    assert limits.max_iterations > 0
    assert limits.max_tokens_per_turn > 0
    assert limits.timeout_seconds > 0


def test_output_contract_has_summary_factors_confidence_and_sources() -> None:
    schema = ExplainMetricOutput.model_json_schema()
    assert {"summary", "factors", "confidence", "sources", "caveats"} <= set(schema["properties"])
    parsed = ExplainMetricOutput.model_validate(VALID_OUTPUT)
    assert parsed.factors[0].entity == "123"
    assert parsed.confidence == "high"


def test_input_rejects_an_inverted_period() -> None:
    with pytest.raises(ValidationError):
        _input(period_from="2026-07-01", period_to="2026-06-01")


def test_input_normalizes_dates_to_iso_with_timezone() -> None:
    assert _input().period_from == "2026-06-01T00:00:00+00:00"


# -------------------------------------------------------------------- leitura


async def test_all_tools_the_agent_receives_are_read_only() -> None:
    host = make_metrics_mcp_host(_upstream)
    tools = await resolve_runtime_tools(explain_metric_agent(), tenant_id=TENANT, mcp_host=host)
    assert len(tools) == 5
    assert {t.name for t in tools} == {
        "mcp__metrics__get_metric_timeseries",
        "mcp__metrics__breakdown_by_dimension",
        "mcp__metrics__compare_periods",
        "mcp__metrics__list_campaigns",
        "mcp__metrics__get_metric_definition",
    }
    # O gate de efeito colateral da F1-T5 marca a descricao da tool que exige
    # confirmacao humana — nenhuma aqui exige, porque nenhuma escreve.
    assert all("efeito colateral" not in t.description for t in tools)


async def test_the_scope_of_the_question_reaches_every_tool() -> None:
    seen: list[httpx.Request] = []

    def upstream(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return _upstream(request)

    host = make_metrics_mcp_host(upstream)
    tools = await resolve_runtime_tools(explain_metric_agent(), tenant_id=TENANT, mcp_host=host)
    bound = {t.name: t for t in bind_tools(tools, _input())}
    breakdown = bound["mcp__metrics__breakdown_by_dimension"]

    # o modelo pede so a metrica e a dimensao, e troca o nivel para campanha
    await breakdown.handler(
        breakdown.params_model.model_validate(
            {"metric": "cpa", "dimension": "campaign_id", "filters": {"level": "campaign"}}
        )
    )

    body = seen[-1].read().decode()
    assert '"projectId":"proj-1"' in body.replace(" ", "")
    assert '"source":"meta_ads"' in body.replace(" ", "")
    # level trocado pelo modelo, action_type do pedido preservado
    assert '"level":"campaign"' in body.replace(" ", "")
    assert '"action_type":"lead"' in body.replace(" ", "")


# ------------------------------------------------------------------ guardrails


async def test_structured_output_is_validated_and_retried_when_invalid() -> None:
    executor, adapter, _ = make_executor(
        [
            # 1o finish sem `confidence` (obrigatorio) -> volta como erro ao agente
            finish_result({"summary": "subiu", "factors": [], "sources": []}),
            finish_result(VALID_OUTPUT),
        ]
    )
    response = await run_agent(
        executor=executor,
        agent=explain_metric_agent(),
        input_data=_input(),
        tenant_id=TENANT,
        mcp_host=make_metrics_mcp_host(_upstream),
    )
    assert response.status == "completed"
    assert response.output == VALID_OUTPUT
    assert adapter.calls == 2


async def test_cost_cap_per_explanation_stops_the_run_cleanly() -> None:
    executor, adapter, _ = make_executor(
        [tool_call_result("mcp__metrics__compare_periods", {"metric": "cpa"})] * 5
    )
    response = await run_agent(
        executor=executor,
        # cap minusculo: a 1a chamada ja estoura
        agent=explain_metric_agent(cost_cap_usd=1e-9),
        input_data=_input(),
        tenant_id=TENANT,
        mcp_host=make_metrics_mcp_host(_upstream),
    )
    assert response.status == "failed"
    assert response.reason == "cost_cap"
    assert response.output is None
    assert adapter.calls == 1  # overshoot maximo = 1 chamada


async def test_mcp_server_down_is_a_clean_failed_run() -> None:
    class _BrokenHost:
        async def tools_for_agent(self, *, tenant_id: str, server_id: str):
            raise ConnectionError("server MCP fora do ar")

    executor, adapter, _ = make_executor([finish_result(VALID_OUTPUT)])
    response = await run_agent(
        executor=executor,
        agent=explain_metric_agent(),
        input_data=_input(),
        tenant_id=TENANT,
        mcp_host=_BrokenHost(),
    )
    assert response.status == "failed"
    assert response.reason == "tools_unavailable"
    assert adapter.calls == 0  # nao gasta LLM sem ferramenta
