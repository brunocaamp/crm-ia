"""Endpoints de agentes (F1-T4): run + descoberta A2A."""

from ai.agents.definition import AgentLimits
from tests.agents.fakes import (
    TENANT,
    finish_result,
    make_agent_client,
    make_test_agent,
    tool_call_result,
)

HEADERS = {"X-Tenant-Id": TENANT}


def test_run_missing_tenant_is_400() -> None:
    client, _, _ = make_agent_client([finish_result({"result": "ok"})])
    response = client.post("/v1/agents/tester/run", json={"input": {"query": "oi"}})
    assert response.status_code == 400
    assert response.json()["error"]["code"] == "missing_tenant"


def test_run_unknown_agent_is_404() -> None:
    client, _, _ = make_agent_client([finish_result({"result": "ok"})])
    response = client.post(
        "/v1/agents/inexistente/run", json={"input": {"query": "oi"}}, headers=HEADERS
    )
    assert response.status_code == 404
    assert response.json()["error"]["code"] == "agent_not_found"


def test_run_invalid_input_is_422() -> None:
    client, _, _ = make_agent_client([finish_result({"result": "ok"})])
    # falta o campo obrigatorio "query"
    response = client.post("/v1/agents/tester/run", json={"input": {}}, headers=HEADERS)
    assert response.status_code == 422
    assert response.json()["error"]["code"] == "invalid_input"


def test_run_happy_path() -> None:
    client, _, _ = make_agent_client(
        [tool_call_result("echo", {"value": "x"}), finish_result({"result": "pronto"})]
    )
    response = client.post(
        "/v1/agents/tester/run", json={"input": {"query": "oi"}}, headers=HEADERS
    )
    assert response.status_code == 200
    data = response.json()
    assert data["status"] == "completed"
    assert data["run_id"].startswith("run-")
    assert data["output"] == {"result": "pronto"}
    assert data["usage"]["iterations"] == 2
    assert "error" not in data  # exclude_none


def test_run_hitting_limit_is_still_200_with_reason() -> None:
    agent = make_test_agent(limits=AgentLimits(max_iterations=2, cost_cap_usd=100.0))
    client, _, _ = make_agent_client([tool_call_result("echo", {"value": "x"})], agent=agent)
    response = client.post(
        "/v1/agents/tester/run", json={"input": {"query": "oi"}}, headers=HEADERS
    )
    # guardrail disparado != erro HTTP: run terminou de forma limpa
    assert response.status_code == 200
    data = response.json()
    assert data["status"] == "failed"
    assert data["reason"] == "max_iterations"
    assert "output" not in data  # exclude_none: sem output num run que falhou


def test_list_agents_exposes_identity_and_io_contract() -> None:
    client, _, _ = make_agent_client([finish_result({"result": "ok"})])
    response = client.get("/v1/agents")
    assert response.status_code == 200
    data = response.json()
    assert data["object"] == "list"
    [info] = data["data"]
    assert info["name"] == "tester"
    assert "query" in info["input_schema"]["properties"]
    assert "result" in info["output_schema"]["properties"]
    assert {t["name"] for t in info["tools"]} == {"echo", "failing"}
    assert info["limits"]["max_iterations"] == 8
