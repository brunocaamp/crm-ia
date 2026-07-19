import pytest

from ai.gateway.routing import MODEL_ROUTES, TIERS, UnknownModelError, resolve_candidates
from tests.gateway.fakes import TENANT, make_settings


def test_tier_expands_chain_into_routes() -> None:
    candidates = resolve_candidates("balanced", TENANT, make_settings())
    # cada modelo da cadeia expande em rota nativa + openrouter, na ordem
    assert (candidates[0].model, candidates[0].provider) == ("claude-sonnet-4-5", "anthropic")
    assert (candidates[1].model, candidates[1].provider) == ("claude-sonnet-4-5", "openrouter")
    assert candidates[1].remote_model == "anthropic/claude-sonnet-4.5"
    # a ordem canonica da cadeia e preservada
    chain_models = [c.model for c in candidates]
    assert chain_models == [m for m in TIERS["balanced"] for _ in MODEL_ROUTES[m]]


def test_tier_respects_tenant_override() -> None:
    settings = make_settings(overrides={TENANT: {"balanced": ["deepseek-chat"]}})
    candidates = resolve_candidates("balanced", TENANT, settings)
    assert [(c.provider, c.remote_model) for c in candidates] == [
        ("deepseek", "deepseek-chat"),
        ("openrouter", "deepseek/deepseek-chat"),
    ]
    # outro tenant continua na cadeia default
    other = resolve_candidates("balanced", "22222222-2222-4222-8222-222222222222", settings)
    assert other[0].model == "claude-sonnet-4-5"


def test_explicit_provider_model() -> None:
    [candidate] = resolve_candidates("openai/gpt-4o-mini", TENANT, make_settings())
    assert candidate.provider == "openai"
    assert candidate.remote_model == "gpt-4o-mini"


def test_explicit_openrouter_with_vendor_slug() -> None:
    # particiona na PRIMEIRA barra: o restante e o ID remoto do OpenRouter
    [candidate] = resolve_candidates(
        "openrouter/meta-llama/llama-3.3-70b-instruct", TENANT, make_settings()
    )
    assert candidate.provider == "openrouter"
    assert candidate.remote_model == "meta-llama/llama-3.3-70b-instruct"


def test_registry_model_returns_native_then_openrouter() -> None:
    routes = resolve_candidates("claude-haiku-4-5", TENANT, make_settings())
    assert [(r.provider, r.remote_model) for r in routes] == [
        ("anthropic", "claude-haiku-4-5"),
        ("openrouter", "anthropic/claude-haiku-4.5"),
    ]


def test_unknown_model_raises() -> None:
    with pytest.raises(UnknownModelError):
        resolve_candidates("modelo-que-nao-existe", TENANT, make_settings())


def test_unknown_provider_prefix_raises() -> None:
    with pytest.raises(UnknownModelError):
        resolve_candidates("provedor-x/gpt-4o", TENANT, make_settings())
