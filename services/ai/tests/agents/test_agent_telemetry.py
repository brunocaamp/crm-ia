"""Tracing do run no Langfuse (F1-T4 + desfecho na F2-T11).

Nao ha Langfuse de verdade aqui (nem deveria): o contrato e lazy — sem chaves no
ambiente, no-op silencioso. O que se prova e que, COM cliente configurado, o run
abre a observation com a identidade certa e a fecha com o desfecho (status,
motivo da parada, custo, iteracoes) — um trace que nao diz como o run terminou
nao serve para auditar custo nem para depurar guardrail.
"""

from unittest.mock import MagicMock

import pytest

from ai.agents import telemetry
from ai.agents.definition import AgentLimits
from tests.agents.fakes import (
    TENANT,
    SampleInput,
    finish_result,
    make_executor,
    make_test_agent,
    tool_call_result,
)

pytestmark = pytest.mark.anyio


def _fake_langfuse(monkeypatch: pytest.MonkeyPatch) -> tuple[MagicMock, MagicMock]:
    observation = MagicMock()
    client = MagicMock()
    client.start_as_current_observation.return_value.__enter__.return_value = observation
    monkeypatch.setattr(telemetry, "_get_langfuse", lambda: client)
    return client, observation


async def test_successful_run_appears_with_its_outcome(monkeypatch: pytest.MonkeyPatch) -> None:
    client, observation = _fake_langfuse(monkeypatch)
    executor, _, _ = make_executor(
        [tool_call_result("echo", {"value": "x"}), finish_result({"result": "pronto"})]
    )

    response = await executor.run(make_test_agent(), SampleInput(query="oi"), tenant_id=TENANT)

    names = [c.kwargs["name"] for c in client.start_as_current_observation.call_args_list]
    assert "agent.run" in names
    assert "agent.iteration" in names and "agent.tool" in names  # pensamento->acao->observacao
    run_call = next(
        c
        for c in client.start_as_current_observation.call_args_list
        if c.kwargs["name"] == "agent.run"
    )
    assert run_call.kwargs["metadata"]["tenantId"] == TENANT
    assert run_call.kwargs["metadata"]["runId"] == response.run_id

    [update] = [c for c in observation.update.call_args_list if "status" in c.kwargs["metadata"]]
    metadata = update.kwargs["metadata"]
    assert metadata["status"] == "completed"
    assert metadata["iterations"] == 2
    assert metadata["costUsd"] == response.usage.cost_usd


async def test_guardrail_stop_is_recorded_with_the_reason(monkeypatch: pytest.MonkeyPatch) -> None:
    _, observation = _fake_langfuse(monkeypatch)
    executor, _, _ = make_executor([tool_call_result("echo", {"value": "x"})])

    await executor.run(
        make_test_agent(limits=AgentLimits(max_iterations=1)),
        SampleInput(query="oi"),
        tenant_id=TENANT,
    )

    [update] = [c for c in observation.update.call_args_list if "status" in c.kwargs["metadata"]]
    assert update.kwargs["metadata"]["status"] == "failed"
    assert update.kwargs["metadata"]["stopReason"] == "max_iterations"


async def test_without_langfuse_keys_the_run_is_untouched(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(telemetry, "_get_langfuse", lambda: None)
    executor, _, _ = make_executor([finish_result({"result": "ok"})])
    response = await executor.run(make_test_agent(), SampleInput(query="oi"), tenant_id=TENANT)
    assert response.status == "completed"
