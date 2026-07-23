"""Testes de endpoint do gateway: shape OpenAI, fallback, caps, SSE, redacao."""

import json

import fakeredis.aioredis
from fastapi.testclient import TestClient

from ai.config import MICRO_USD, Settings
from ai.gateway.adapters.base import CompletionResult, ProviderAdapter, ProviderUnavailable
from ai.gateway.breaker import CircuitBreaker
from ai.gateway.costs import CostTracker, current_month
from ai.gateway.schemas import FunctionCall, ToolCall
from ai.gateway.service import GatewayService
from ai.main import create_app
from tests.gateway.fakes import FAKE_KEY, TENANT, FakeAdapter, make_settings

BODY = {
    "model": "balanced",
    "messages": [{"role": "user", "content": "oi"}],
}
HEADERS = {"X-Tenant-Id": TENANT, "X-Session-Id": "sessao-e2e", "X-Project-Id": "proj-e2e"}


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
    client, _ = make_client({"anthropic": FakeAdapter("anthropic")})
    response = client.post("/v1/chat/completions", json=BODY)
    assert response.status_code == 400
    assert response.json()["error"]["code"] == "missing_tenant"


def test_completion_has_openai_shape() -> None:
    client, _ = make_client({"anthropic": FakeAdapter("anthropic", text="resposta!")})
    response = client.post("/v1/chat/completions", json=BODY, headers=HEADERS)
    assert response.status_code == 200
    data = response.json()
    assert data["object"] == "chat.completion"
    assert data["id"].startswith("chatcmpl-")
    assert data["model"] == "claude-sonnet-4-5"
    assert data["provider"] == "anthropic"
    [choice] = data["choices"]
    assert choice["message"] == {"role": "assistant", "content": "resposta!"}
    assert choice["finish_reason"] == "stop"
    usage = data["usage"]
    assert usage["prompt_tokens"] == 100
    assert usage["completion_tokens"] == 50
    assert usage["total_tokens"] == 150
    assert usage["cost_usd"] > 0


def test_fallback_provider_a_fails_b_serves() -> None:
    # balanced: claude-sonnet(anthropic) -> gpt-4o(openai); anthropic falha
    failing = FakeAdapter(
        "anthropic", fail_with=ProviderUnavailable("anthropic", "erro 503 do provedor")
    )
    healthy = FakeAdapter("openai", text="fallback ok")
    client, _ = make_client({"anthropic": failing, "openai": healthy})

    response = client.post("/v1/chat/completions", json=BODY, headers=HEADERS)
    assert response.status_code == 200
    data = response.json()
    assert data["provider"] == "openai"  # trocou de provedor sem mudar o chamador
    assert data["model"] == "gpt-4o"
    assert data["choices"][0]["message"]["content"] == "fallback ok"
    assert failing.calls == 1
    assert healthy.calls == 1


def test_all_providers_failed_is_502_with_reasons() -> None:
    adapters = {
        "anthropic": FakeAdapter(
            "anthropic", fail_with=ProviderUnavailable("anthropic", "erro 500 do provedor")
        ),
        "openai": FakeAdapter(
            "openai", fail_with=ProviderUnavailable("openai", "timeout/erro de conexao")
        ),
    }
    client, _ = make_client(adapters)
    response = client.post("/v1/chat/completions", json=BODY, headers=HEADERS)
    assert response.status_code == 502
    error = response.json()["error"]
    assert error["code"] == "all_providers_failed"
    assert "anthropic" in error["message"]


def test_no_provider_with_key_is_503() -> None:
    client, _ = make_client({})  # nenhum adapter = nenhuma chave configurada
    response = client.post("/v1/chat/completions", json=BODY, headers=HEADERS)
    assert response.status_code == 503
    assert response.json()["error"]["code"] == "no_provider_available"


def test_unknown_model_is_404() -> None:
    client, _ = make_client({"anthropic": FakeAdapter("anthropic")})
    body = {**BODY, "model": "modelo-inexistente"}
    response = client.post("/v1/chat/completions", json=body, headers=HEADERS)
    assert response.status_code == 404
    assert response.json()["error"]["code"] == "model_not_found"


def test_cost_cap_returns_429_with_clear_error() -> None:
    # FakeServer compartilhado: client sync faz o preload do acumulado, o
    # client async (do app) enxerga o mesmo estado.
    server = fakeredis.FakeServer()
    async_client = fakeredis.aioredis.FakeRedis(server=server, decode_responses=True)
    sync_client = fakeredis.FakeRedis(server=server, decode_responses=True)
    client, _ = make_client({"anthropic": FakeAdapter("anthropic")}, redis_client=async_client)

    # estoura o cap mensal do tenant ($25) antes da chamada
    sync_client.hset(f"ai:usage:{TENANT}:{current_month()}", "cost_micro_usd", 26 * MICRO_USD)

    response = client.post("/v1/chat/completions", json=BODY, headers=HEADERS)
    assert response.status_code == 429
    error = response.json()["error"]
    assert error["code"] == "cost_cap_exceeded"
    assert "tenant" in error["message"]
    assert "US$" in error["message"]


def test_completion_charges_usage() -> None:
    client, redis_client = make_client({"anthropic": FakeAdapter("anthropic")})
    client.post("/v1/chat/completions", json=BODY, headers=HEADERS)

    response = client.get(
        "/v1/usage",
        params={"tenant_id": TENANT, "project_id": "proj-e2e", "session_id": "sessao-e2e"},
    )
    assert response.status_code == 200
    usage = response.json()
    assert usage["tenant"]["prompt_tokens"] == 100
    assert usage["tenant"]["requests"] == 1
    assert usage["session"]["completion_tokens"] == 50
    assert usage["project"]["cost_usd"] > 0


def test_stream_returns_uniform_sse() -> None:
    client, _ = make_client({"anthropic": FakeAdapter("anthropic", text="olá streaming")})
    body = {**BODY, "stream": True}
    response = client.post("/v1/chat/completions", json=body, headers=HEADERS)
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/event-stream")

    lines = [line for line in response.text.split("\n\n") if line.startswith("data: ")]
    assert lines[-1] == "data: [DONE]"
    chunks = [json.loads(line.removeprefix("data: ")) for line in lines[:-1]]

    assert chunks[0]["choices"][0]["delta"]["role"] == "assistant"
    content = "".join(
        c["choices"][0]["delta"].get("content") or "" for c in chunks if c.get("choices")
    )
    assert content == "olá streaming"
    assert all(c["object"] == "chat.completion.chunk" for c in chunks)
    # penultimo chunk util carrega usage com extensao cost_usd
    usage_chunks = [c for c in chunks if c.get("usage")]
    assert len(usage_chunks) == 1
    assert usage_chunks[0]["usage"]["total_tokens"] == 150
    assert usage_chunks[0]["usage"]["cost_usd"] > 0
    # finish_reason presente em algum chunk
    assert any(c["choices"][0].get("finish_reason") == "stop" for c in chunks)


def test_stream_fallback_on_open_failure() -> None:
    failing = FakeAdapter(
        "anthropic", fail_with=ProviderUnavailable("anthropic", "erro 503 do provedor")
    )
    healthy = FakeAdapter("openai", text="stream via fallback")
    client, _ = make_client({"anthropic": failing, "openai": healthy})

    body = {**BODY, "stream": True}
    response = client.post("/v1/chat/completions", json=body, headers=HEADERS)
    assert response.status_code == 200

    lines = [line for line in response.text.split("\n\n") if line.startswith("data: ")]
    chunks = [json.loads(line.removeprefix("data: ")) for line in lines if "[DONE]" not in line]
    content = "".join(
        c["choices"][0]["delta"].get("content") or "" for c in chunks if c.get("choices")
    )
    assert content == "stream via fallback"
    assert all(c["provider"] == "openai" for c in chunks)


def test_stream_charges_usage_at_end() -> None:
    client, _ = make_client({"anthropic": FakeAdapter("anthropic")})
    client.post("/v1/chat/completions", json={**BODY, "stream": True}, headers=HEADERS)
    usage = client.get("/v1/usage", params={"tenant_id": TENANT}).json()
    assert usage["tenant"]["requests"] == 1
    assert usage["tenant"]["completion_tokens"] == 50


def test_error_responses_never_leak_key_material() -> None:
    # 🔒 mesmo com todos os provedores falhando, nenhum material de chave
    # aparece em nenhuma resposta do gateway.
    adapters = {
        "anthropic": FakeAdapter(
            "anthropic", fail_with=ProviderUnavailable("anthropic", "erro 500 do provedor")
        ),
        "openai": FakeAdapter(
            "openai", fail_with=ProviderUnavailable("openai", "chave invalida ou sem permissao")
        ),
    }
    client, _ = make_client(adapters)
    response = client.post("/v1/chat/completions", json=BODY, headers=HEADERS)
    assert FAKE_KEY not in response.text
    assert "sk-test" not in response.text


_TOOLS = [
    {
        "type": "function",
        "function": {
            "name": "calc",
            "description": "calcula",
            "parameters": {"type": "object", "properties": {}},
        },
    }
]


def test_stream_with_tools_is_400() -> None:
    client, _ = make_client({"anthropic": FakeAdapter("anthropic")})
    body = {**BODY, "stream": True, "tools": _TOOLS}
    response = client.post("/v1/chat/completions", json=body, headers=HEADERS)
    assert response.status_code == 400
    assert response.json()["error"]["code"] == "tools_streaming_unsupported"


def test_completion_with_tool_calls_shape() -> None:
    # FakeAdapter scriptado devolve uma tool_call — a resposta deve expor
    # tool_calls + finish_reason "tool_calls" e content ausente.
    tool_call = CompletionResult(
        text="",
        finish_reason="tool_calls",
        prompt_tokens=10,
        completion_tokens=5,
        tool_calls=(ToolCall(id="call_1", function=FunctionCall(name="calc", arguments="{}")),),
    )
    adapter = FakeAdapter("anthropic", script=[tool_call])
    client, _ = make_client({"anthropic": adapter})
    body = {**BODY, "tools": _TOOLS, "tool_choice": "required"}
    response = client.post("/v1/chat/completions", json=body, headers=HEADERS)
    assert response.status_code == 200
    choice = response.json()["choices"][0]
    assert choice["finish_reason"] == "tool_calls"
    assert "content" not in choice["message"]  # exclude_none
    assert choice["message"]["tool_calls"][0]["function"]["name"] == "calc"


def test_models_endpoint_reports_availability() -> None:
    client, _ = make_client({"anthropic": FakeAdapter("anthropic")})
    response = client.get("/v1/models")
    assert response.status_code == 200
    data = response.json()
    by_id = {m["id"]: m for m in data["data"]}
    assert by_id["claude-sonnet-4-5"]["available"] is True
    assert by_id["gpt-4o"]["available"] is False
    assert "balanced" in data["tiers"]


def test_usage_endpoint_requires_tenant() -> None:
    client, _ = make_client({})
    response = client.get("/v1/usage")
    assert response.status_code == 400
    assert response.json()["error"]["code"] == "missing_tenant"


def test_openrouter_serves_canonical_model_when_native_has_no_key() -> None:
    # Cenario real do projeto: so OPENROUTER_API_KEY configurada para os
    # modelos nao-OpenAI. O chamador pede o modelo canonico e o gateway
    # resolve a rota agregadora com o ID remoto do OpenRouter — sem o
    # chamador mudar nada ("trocar de provedor sem mudar o chamador").
    openrouter = FakeAdapter("openrouter", text="via agregador")
    client, _ = make_client({"openrouter": openrouter})

    body = {**BODY, "model": "claude-sonnet-4-5"}
    response = client.post("/v1/chat/completions", json=body, headers=HEADERS)
    assert response.status_code == 200
    data = response.json()
    assert data["provider"] == "openrouter"
    # resposta mantem o nome canonico; o upstream recebeu o slug do OpenRouter
    assert data["model"] == "claude-sonnet-4-5"
    assert openrouter.last_model == "anthropic/claude-sonnet-4.5"


def test_openrouter_covers_whole_tier_alone() -> None:
    openrouter = FakeAdapter("openrouter")
    client, _ = make_client({"openrouter": openrouter})
    response = client.post("/v1/chat/completions", json=BODY, headers=HEADERS)
    assert response.status_code == 200
    data = response.json()
    assert data["provider"] == "openrouter"
    # 1o candidato viavel do tier balanced via agregador
    assert data["model"] == "claude-sonnet-4-5"


def test_models_endpoint_marks_everything_available_with_openrouter_only() -> None:
    client, _ = make_client({"openrouter": FakeAdapter("openrouter")})
    data = client.get("/v1/models").json()
    assert all(m["available"] for m in data["data"])
    assert all("openrouter" in m["providers"] for m in data["data"])
