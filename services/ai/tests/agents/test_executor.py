"""Loop ReAct + guardrails (F1-T4) — mapeado aos criterios de aceite."""

import json

import pytest

from ai.agents.definition import AgentLimits
from ai.gateway.adapters.base import CompletionResult, ProviderUnavailable
from ai.gateway.costs import current_month
from ai.gateway.schemas import FunctionCall, ToolCall
from tests.agents.fakes import (
    TENANT,
    SampleInput,
    finish_result,
    make_executor,
    make_test_agent,
    slow_tool,
    tool_call_result,
)
from tests.gateway.fakes import FAKE_KEY

pytestmark = pytest.mark.anyio

INPUT = SampleInput(query="oi")


def _tool_messages(params) -> list[str]:
    """Contents das mensagens role='tool' de um ChatParams capturado."""
    return [m.content or "" for m in params.messages if m.role == "tool"]


# --------------------------------------------------- aceite: resolve com tools


async def test_happy_path_one_tool_then_finish() -> None:
    executor, adapter, redis_client = make_executor(
        [tool_call_result("echo", {"value": "abc"}), finish_result({"result": "pronto"})]
    )
    response = await executor.run(make_test_agent(), INPUT, tenant_id=TENANT)

    assert response.status == "completed"
    assert response.output == {"result": "pronto"}
    assert response.usage.iterations == 2
    assert response.usage.cost_usd > 0
    # o resultado da tool echo foi injetado no historico do 2o turno
    assert any("echo" in c for c in _tool_messages(adapter.params_history[1]))
    # charge de fato aconteceu no Redis (2 requests)
    raw = await redis_client.hget(f"ai:usage:{TENANT}:{current_month()}", "requests")
    assert int(raw) == 2


# --------------------------------------------------- aceite: nunca ultrapassa


async def test_max_iterations_cuts_infinite_loop() -> None:
    # Modelo nunca chama finish (script repete a mesma tool_call).
    executor, adapter, _ = make_executor([tool_call_result("echo", {"value": "x"})])
    agent = make_test_agent(limits=AgentLimits(max_iterations=3, cost_cap_usd=100.0))
    response = await executor.run(agent, INPUT, tenant_id=TENANT)

    assert response.status == "failed"
    assert response.reason == "max_iterations"
    assert adapter.calls == 3


async def test_timeout_cuts_slow_tool() -> None:
    executor, _, _ = make_executor([tool_call_result("slow", {})])
    agent = make_test_agent(tools=(slow_tool(),), limits=AgentLimits(timeout_seconds=0.05))
    response = await executor.run(agent, INPUT, tenant_id=TENANT)

    assert response.status == "failed"
    assert response.reason == "timeout"


async def test_run_cost_cap_stops_with_max_one_overshoot() -> None:
    executor, adapter, _ = make_executor([tool_call_result("echo", {"value": "x"})])
    agent = make_test_agent(limits=AgentLimits(cost_cap_usd=1e-9, max_iterations=100))
    response = await executor.run(agent, INPUT, tenant_id=TENANT)

    assert response.status == "failed"
    assert response.reason == "cost_cap"
    assert adapter.calls == 1  # overshoot maximo = 1 chamada


async def test_gateway_session_cap_is_backstop() -> None:
    from tests.gateway.fakes import make_settings

    # cap de sessao zero: a 1a checagem do gateway ja barra (backstop por run).
    executor, adapter, _ = make_executor(
        [finish_result({"result": "ok"})], settings=make_settings(session_cap_usd=0.0)
    )
    response = await executor.run(make_test_agent(), INPUT, tenant_id=TENANT)

    assert response.status == "failed"
    assert response.reason == "cost_cap"  # nao 500
    assert adapter.calls == 0
    assert FAKE_KEY not in (response.error or "")


# --------------------------------------------------- aceite: parse falho retry


async def test_parse_failure_retries_then_succeeds() -> None:
    executor, adapter, _ = make_executor(
        [finish_result({"errado": "x"}), finish_result({"result": "ok"})]
    )
    response = await executor.run(make_test_agent(), INPUT, tenant_id=TENANT)

    assert response.status == "completed"
    assert response.output == {"result": "ok"}
    # o erro de validacao voltou ao agente no 2o turno
    assert any("output_validation_error" in c for c in _tool_messages(adapter.params_history[1]))


async def test_parse_retries_exhausted() -> None:
    executor, adapter, _ = make_executor([finish_result({"errado": "x"})])
    agent = make_test_agent(limits=AgentLimits(max_parse_retries=1))
    response = await executor.run(agent, INPUT, tenant_id=TENANT)

    assert response.status == "failed"
    assert response.reason == "parse_retries_exhausted"
    assert adapter.calls == 2  # 1 tentativa + 1 retry


# --------------------------------------------------- aceite: erro de tool


async def test_tool_error_returns_to_agent() -> None:
    executor, adapter, _ = make_executor(
        [tool_call_result("failing", {}), finish_result({"result": "recuperado"})]
    )
    response = await executor.run(make_test_agent(), INPUT, tenant_id=TENANT)

    assert response.status == "completed"
    # o erro estruturado da tool apareceu no historico (loop nao quebrou)
    error_msg = _tool_messages(adapter.params_history[1])[0]
    assert json.loads(error_msg)["error"]["type"] == "boom"


async def test_unknown_tool_and_invalid_json_args_return_errors() -> None:
    invalid_args = CompletionResult(
        text="",
        finish_reason="tool_calls",
        prompt_tokens=10,
        completion_tokens=5,
        tool_calls=(ToolCall(id="c1", function=FunctionCall(name="echo", arguments="{nao-json")),),
    )
    unknown = tool_call_result("inexistente", {}, call_id="c2")
    executor, adapter, _ = make_executor([invalid_args, unknown, finish_result({"result": "ok"})])
    response = await executor.run(make_test_agent(), INPUT, tenant_id=TENANT)

    assert response.status == "completed"
    # historico acumula: a mensagem de erro mais recente e a ultima role="tool"
    assert json.loads(_tool_messages(adapter.params_history[1])[-1])["error"]["type"] == (
        "invalid_arguments"
    )
    assert json.loads(_tool_messages(adapter.params_history[2])[-1])["error"]["type"] == (
        "unknown_tool"
    )


async def test_parallel_tool_calls_all_answered() -> None:
    two_calls = CompletionResult(
        text="",
        finish_reason="tool_calls",
        prompt_tokens=10,
        completion_tokens=5,
        tool_calls=(
            ToolCall(id="a", function=FunctionCall(name="echo", arguments='{"value": "1"}')),
            ToolCall(id="b", function=FunctionCall(name="echo", arguments='{"value": "2"}')),
        ),
    )
    executor, adapter, _ = make_executor([two_calls, finish_result({"result": "ok"})])
    response = await executor.run(make_test_agent(), INPUT, tenant_id=TENANT)

    assert response.status == "completed"
    # ambas as tool_call_id foram respondidas antes do turno seguinte
    ids = [m.tool_call_id for m in adapter.params_history[1].messages if m.role == "tool"]
    assert ids == ["a", "b"]


async def test_text_without_tool_call_gets_nudge() -> None:
    plain_text = CompletionResult(
        text="respondi em texto", finish_reason="stop", prompt_tokens=10, completion_tokens=5
    )
    executor, adapter, _ = make_executor([plain_text, finish_result({"result": "ok"})])
    response = await executor.run(make_test_agent(), INPUT, tenant_id=TENANT)

    assert response.status == "completed"
    # o nudge (mensagem user) foi injetado apos o turno sem tool_call
    user_contents = [m.content for m in adapter.params_history[1].messages if m.role == "user"]
    assert any("finish" in (c or "") for c in user_contents)


async def test_all_providers_failed_is_clean_failure() -> None:
    executor, _, _ = make_executor([ProviderUnavailable("anthropic", "erro 500 do provedor")])
    response = await executor.run(make_test_agent(), INPUT, tenant_id=TENANT)

    assert response.status == "failed"
    assert response.reason == "gateway_error"
    assert FAKE_KEY not in (response.error or "")
