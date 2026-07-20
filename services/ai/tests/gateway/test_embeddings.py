"""Testes do endpoint de embeddings do gateway (F1-T3)."""

import fakeredis.aioredis
from fastapi.testclient import TestClient

from ai.config import Settings
from ai.gateway.adapters.base import ProviderAdapter, ProviderUnavailable
from ai.gateway.breaker import CircuitBreaker
from ai.gateway.costs import CostTracker
from ai.gateway.service import GatewayService
from ai.main import create_app
from tests.gateway.fakes import FAKE_KEY, TENANT, FakeAdapter, make_settings

BODY = {"model": "text-embedding-3-large", "input": ["ola mundo", "segundo texto"]}
HEADERS = {"X-Tenant-Id": TENANT, "X-Session-Id": "sessao-emb", "X-Project-Id": "proj-emb"}


def make_client(
    adapters: dict[str, ProviderAdapter],
    *,
    settings: Settings | None = None,
    redis_client: fakeredis.aioredis.FakeRedis | None = None,
) -> tuple[TestClient, fakeredis.aioredis.FakeRedis]:
    settings = settings or make_settings()
    redis_client = redis_client or fakeredis.aioredis.FakeRedis(decode_responses=True)
    costs = CostTracker(redis_client, settings)
    gateway = GatewayService(adapters, CircuitBreaker(redis_client), costs, settings)
    app = create_app(settings=settings, redis_client=redis_client, gateway=gateway)
    return TestClient(app), redis_client


def test_missing_tenant_header_is_400() -> None:
    client, _ = make_client({"openai": FakeAdapter("openai")})
    response = client.post("/v1/embeddings", json=BODY)
    assert response.status_code == 400
    assert response.json()["error"]["code"] == "missing_tenant"


def test_embeddings_openai_shape() -> None:
    client, _ = make_client({"openai": FakeAdapter("openai", prompt_tokens=7)})
    response = client.post("/v1/embeddings", json=BODY, headers=HEADERS)
    assert response.status_code == 200
    data = response.json()
    assert data["object"] == "list"
    assert data["model"] == "text-embedding-3-large"
    assert data["provider"] == "openai"
    assert len(data["data"]) == 2
    assert data["data"][0] == {"object": "embedding", "index": 0, "embedding": [0.1, 0.2, 0.3]}
    assert data["data"][1]["index"] == 1
    assert data["usage"]["prompt_tokens"] == 7
    assert data["usage"]["cost_usd"] > 0


def test_string_input_returns_single_embedding() -> None:
    client, _ = make_client({"openai": FakeAdapter("openai")})
    response = client.post(
        "/v1/embeddings",
        json={"model": "text-embedding-3-large", "input": "texto unico"},
        headers=HEADERS,
    )
    assert response.status_code == 200
    assert len(response.json()["data"]) == 1


def test_no_openai_key_is_503() -> None:
    # gemini tem chave mas nao embeda; sem openai → nenhum provedor de embedding
    client, _ = make_client({"gemini": FakeAdapter("gemini")})
    response = client.post("/v1/embeddings", json=BODY, headers=HEADERS)
    assert response.status_code == 503
    assert response.json()["error"]["code"] == "no_provider_available"


def test_unknown_embedding_model_is_404() -> None:
    client, _ = make_client({"openai": FakeAdapter("openai")})
    response = client.post(
        "/v1/embeddings",
        json={"model": "modelo-inexistente", "input": "x"},
        headers=HEADERS,
    )
    assert response.status_code == 404
    assert response.json()["error"]["code"] == "model_not_found"


def test_embeddings_charge_usage() -> None:
    client, redis_client = make_client({"openai": FakeAdapter("openai", prompt_tokens=100)})
    client.post("/v1/embeddings", json=BODY, headers=HEADERS)
    usage = client.get("/v1/usage", params={"tenant_id": TENANT, "session_id": "sessao-emb"}).json()
    assert usage["tenant"]["prompt_tokens"] == 100
    assert usage["tenant"]["completion_tokens"] == 0  # embedding nao tem output
    assert usage["tenant"]["cost_usd"] > 0


def test_provider_failure_is_502() -> None:
    failing = FakeAdapter("openai", fail_with=ProviderUnavailable("openai", "erro 500 do provedor"))
    client, _ = make_client({"openai": failing})
    response = client.post("/v1/embeddings", json=BODY, headers=HEADERS)
    assert response.status_code == 502
    assert response.json()["error"]["code"] == "all_providers_failed"


def test_error_response_never_leaks_key() -> None:
    failing = FakeAdapter(
        "openai", fail_with=ProviderUnavailable("openai", "chave invalida ou sem permissao")
    )
    client, _ = make_client({"openai": failing})
    response = client.post("/v1/embeddings", json=BODY, headers=HEADERS)
    assert FAKE_KEY not in response.text
    assert "sk-test" not in response.text
