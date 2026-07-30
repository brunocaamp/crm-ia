"""Wiring de producao do main.py (F1-T6, + metricas na F2-T10).

`create_app()` SEM `mcp_host` injetado e o caminho REAL (nao o de teste das
F1-T5/F1-T6): constroi o app interno via ASGITransport e registra os servers
de 1a parte no catalogo do McpHost. Este teste prova que esse caminho
funciona (nao so o atalho de injecao usado pelos outros testes)."""

import fakeredis.aioredis
from fastapi.testclient import TestClient

from ai.gateway.breaker import CircuitBreaker
from ai.gateway.costs import CostTracker
from ai.gateway.service import GatewayService
from ai.main import create_app
from ai.mcp.client import namespaced_tool_name
from tests.gateway.fakes import make_settings

TENANT = "tenant-wiring-1"


def _client() -> TestClient:
    settings = make_settings()
    redis_client = fakeredis.aioredis.FakeRedis(decode_responses=True)
    gateway = GatewayService(
        {}, CircuitBreaker(redis_client), CostTracker(redis_client, settings), settings
    )
    app = create_app(settings=settings, redis_client=redis_client, gateway=gateway)
    return TestClient(app)


def test_first_party_servers_registered_and_always_authorized() -> None:
    client = _client()
    resp = client.get("/v1/mcp/servers", headers={"X-Tenant-Id": TENANT})
    assert resp.status_code == 200
    data = {s["id"]: s for s in resp.json()["data"]}
    assert {"crm", "meta", "runrunit", "metrics"} <= set(data)
    assert all(s["authorized"] for s in data.values())


def test_crm_tools_listable_via_asgi_mount_no_real_network() -> None:
    client = _client()
    resp = client.get("/v1/mcp/servers/crm/tools", headers={"X-Tenant-Id": TENANT})
    assert resp.status_code == 200
    names = {t["server_tool"] for t in resp.json()["data"]}
    assert names == {"list_projects", "get_project", "list_folders"}


def test_meta_and_runrunit_tools_listable_via_asgi_mount() -> None:
    client = _client()
    meta_resp = client.get("/v1/mcp/servers/meta/tools", headers={"X-Tenant-Id": TENANT})
    assert meta_resp.status_code == 200
    meta_names = {t["server_tool"] for t in meta_resp.json()["data"]}
    assert meta_names == {"get_ad_account_insights", "list_campaigns", "list_ads"}

    runrunit_resp = client.get("/v1/mcp/servers/runrunit/tools", headers={"X-Tenant-Id": TENANT})
    assert runrunit_resp.status_code == 200
    runrunit_names = {t["server_tool"] for t in runrunit_resp.json()["data"]}
    assert runrunit_names == {"list_tasks", "get_task"}


def test_metrics_tools_listable_via_asgi_mount() -> None:
    client = _client()
    resp = client.get("/v1/mcp/servers/metrics/tools", headers={"X-Tenant-Id": TENANT})
    assert resp.status_code == 200
    tools = resp.json()["data"]
    assert {t["server_tool"] for t in tools} == {
        "get_metric_timeseries",
        "breakdown_by_dimension",
        "compare_periods",
        "list_campaigns",
        "get_metric_definition",
    }
    # 🔒 Nenhuma exige confirmacao humana porque nenhuma tem efeito colateral —
    # o gate da F1-T5 nao tem o que bloquear aqui (criterio "nenhuma escreve").
    assert all(t["read_only"] for t in tools)


def test_metrics_and_meta_list_campaigns_do_not_collide() -> None:
    # Os dois servers tem uma tool `list_campaigns`, e sao coisas diferentes:
    # a do 'meta' le o cadastro da plataforma (tem NOME), a de 'metrics' lista
    # quem tem dado na nossa serie (so ID). O namespace por server e o que
    # mantem as duas disponiveis ao agente sem ambiguidade.
    assert namespaced_tool_name("meta", "list_campaigns") != namespaced_tool_name(
        "metrics", "list_campaigns"
    )


def test_meta_tool_without_credential_is_a_clear_tool_error() -> None:
    # get_ad_account_insights e read-only (executa direto, sem confirm) mas
    # sem credencial configurada falha como erro de negocio claro — nunca
    # como 500/crash, e nunca ecoa nada alem da mensagem sanitizada.
    client = _client()
    resp = client.post(
        "/v1/mcp/servers/meta/tools/get_ad_account_insights/call",
        headers={"X-Tenant-Id": TENANT},
        json={"arguments": {}},
    )
    assert resp.status_code == 400
    assert resp.json()["error"]["code"] == "mcp_tool_error"
    assert "credencial do Meta Ads" in resp.json()["error"]["message"]
