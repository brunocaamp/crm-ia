"""Endpoints de credencial dos providers externos (F1-T6): PUT/GET/DELETE."""

import fakeredis.aioredis
from fastapi.testclient import TestClient

from ai.gateway.breaker import CircuitBreaker
from ai.gateway.costs import CostTracker
from ai.gateway.service import GatewayService
from ai.main import create_app
from tests.gateway.fakes import make_settings

TENANT_A = "tenant-a"
TENANT_B = "tenant-b"


def _client() -> TestClient:
    settings = make_settings()
    redis_client = fakeredis.aioredis.FakeRedis(decode_responses=True)
    gateway = GatewayService(
        {}, CircuitBreaker(redis_client), CostTracker(redis_client, settings), settings
    )
    return TestClient(create_app(settings=settings, redis_client=redis_client, gateway=gateway))


def test_requires_tenant_header() -> None:
    client = _client()
    resp = client.put("/v1/integrations/meta/credentials", json={"credential": {}})
    assert resp.status_code == 400


def test_rejects_missing_required_fields() -> None:
    client = _client()
    resp = client.put(
        "/v1/integrations/meta/credentials",
        headers={"X-Tenant-Id": TENANT_A},
        json={"credential": {"access_token": "tok"}},  # falta ad_account_id
    )
    assert resp.status_code == 400
    assert resp.json()["error"]["code"] == "invalid_credential"


def test_set_get_delete_roundtrip() -> None:
    client = _client()
    headers = {"X-Tenant-Id": TENANT_A}

    before = client.get("/v1/integrations/meta/credentials", headers=headers)
    assert before.json()["configured"] is False

    saved = client.put(
        "/v1/integrations/meta/credentials",
        headers=headers,
        json={"credential": {"access_token": "tok", "ad_account_id": "123"}},
    )
    assert saved.status_code == 200

    after = client.get("/v1/integrations/meta/credentials", headers=headers)
    assert after.json()["configured"] is True
    # GET nunca ecoa a credencial de volta.
    assert "access_token" not in after.text

    deleted = client.delete("/v1/integrations/meta/credentials", headers=headers)
    assert deleted.status_code == 200
    gone = client.get("/v1/integrations/meta/credentials", headers=headers)
    assert gone.json()["configured"] is False


def test_tenant_isolation() -> None:
    client = _client()
    client.put(
        "/v1/integrations/runrunit/credentials",
        headers={"X-Tenant-Id": TENANT_A},
        json={"credential": {"app_key": "a", "user_token": "b"}},
    )
    status_b = client.get(
        "/v1/integrations/runrunit/credentials", headers={"X-Tenant-Id": TENANT_B}
    )
    assert status_b.json()["configured"] is False


def test_unknown_provider_is_422() -> None:
    client = _client()
    resp = client.put(
        "/v1/integrations/bogus/credentials",
        headers={"X-Tenant-Id": TENANT_A},
        json={"credential": {}},
    )
    assert resp.status_code == 422
