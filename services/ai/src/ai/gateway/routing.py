"""Registry de modelos e politica de roteamento (custo/capacidade/tenant).

O campo `model` do request aceita 3 formas:
- tier ("fast" | "balanced" | "deep") → cadeia de candidatos ordenada por
  politica (custo/capacidade), com fallback entre provedores;
- "provider/model" explicito → candidato unico (parte apos a 1a barra e o ID
  remoto; p/ OpenRouter isso permite "openrouter/anthropic/claude-sonnet-4.5");
- nome canonico do registry → TODAS as rotas daquele modelo.

Rotas (F1-T1 + OpenRouter): um modelo canonico pode ser atendido por mais de
um upstream — a rota nativa vem primeiro (menos intermediarios) e o OpenRouter
(agregador, uma chave so) e o fallback. Sem chave nativa, o OpenRouter vira o
caminho efetivo sem o chamador mudar nada.

Por tenant: AI_TENANT_TIER_OVERRIDES ({tenantId: {tier: [modelos...]}})
substitui a cadeia default do tier para aquele tenant.
"""

from dataclasses import dataclass

from ai.config import PROVIDER_NAMES, Settings


class UnknownModelError(Exception):
    def __init__(self, model: str) -> None:
        self.model = model
        super().__init__(f"modelo/tier desconhecido: {model}")


@dataclass(frozen=True)
class ModelSpec:
    # Nome canonico: chave de preco (pricing.py) e campo `model` da resposta.
    model: str
    # Upstream que atende esta rota.
    provider: str
    # ID que o upstream entende (no OpenRouter inclui o vendor: "anthropic/...").
    remote_model: str


def _native(model: str, provider: str) -> ModelSpec:
    return ModelSpec(model=model, provider=provider, remote_model=model)


def _via_openrouter(model: str, remote: str) -> ModelSpec:
    return ModelSpec(model=model, provider="openrouter", remote_model=remote)


# Modelo canonico → rotas em ordem de preferencia (nativa primeiro).
# Adicionar modelo novo = uma entrada aqui + preco em pricing.py (senao cobra
# o default conservador). IDs OpenRouter usam o slug vendor/modelo deles.
MODEL_ROUTES: dict[str, list[ModelSpec]] = {
    "gpt-4o": [_native("gpt-4o", "openai"), _via_openrouter("gpt-4o", "openai/gpt-4o")],
    "gpt-4o-mini": [
        _native("gpt-4o-mini", "openai"),
        _via_openrouter("gpt-4o-mini", "openai/gpt-4o-mini"),
    ],
    "gpt-4.1": [_native("gpt-4.1", "openai"), _via_openrouter("gpt-4.1", "openai/gpt-4.1")],
    "gpt-4.1-mini": [
        _native("gpt-4.1-mini", "openai"),
        _via_openrouter("gpt-4.1-mini", "openai/gpt-4.1-mini"),
    ],
    "claude-sonnet-4-5": [
        _native("claude-sonnet-4-5", "anthropic"),
        _via_openrouter("claude-sonnet-4-5", "anthropic/claude-sonnet-4.5"),
    ],
    "claude-haiku-4-5": [
        _native("claude-haiku-4-5", "anthropic"),
        _via_openrouter("claude-haiku-4-5", "anthropic/claude-haiku-4.5"),
    ],
    "claude-opus-4-1": [
        _native("claude-opus-4-1", "anthropic"),
        _via_openrouter("claude-opus-4-1", "anthropic/claude-opus-4.1"),
    ],
    "gemini-2.5-flash": [
        _native("gemini-2.5-flash", "gemini"),
        _via_openrouter("gemini-2.5-flash", "google/gemini-2.5-flash"),
    ],
    "gemini-2.5-pro": [
        _native("gemini-2.5-pro", "gemini"),
        _via_openrouter("gemini-2.5-pro", "google/gemini-2.5-pro"),
    ],
    "deepseek-chat": [
        _native("deepseek-chat", "deepseek"),
        _via_openrouter("deepseek-chat", "deepseek/deepseek-chat"),
    ],
    "deepseek-reasoner": [
        _native("deepseek-reasoner", "deepseek"),
        _via_openrouter("deepseek-reasoner", "deepseek/deepseek-r1"),
    ],
    "glm-4.6": [_native("glm-4.6", "glm"), _via_openrouter("glm-4.6", "z-ai/glm-4.6")],
    "glm-4.5-air": [
        _native("glm-4.5-air", "glm"),
        _via_openrouter("glm-4.5-air", "z-ai/glm-4.5-air"),
    ],
}

# Cadeias default por tier, ordenadas por politica custo/capacidade: `fast`
# prioriza baratos, `balanced` equilibrio, `deep` capacidade maxima.
TIERS: dict[str, list[str]] = {
    "fast": ["gemini-2.5-flash", "gpt-4o-mini", "deepseek-chat", "glm-4.5-air"],
    "balanced": ["claude-sonnet-4-5", "gpt-4o", "gemini-2.5-pro", "deepseek-chat"],
    "deep": ["claude-opus-4-1", "gpt-4.1", "claude-sonnet-4-5"],
}


# Embeddings so pela OpenAI nativa (OpenRouter nao faz embeddings de forma
# confiavel). Sem cadeia/fallback: modelo → provedor unico. `remote_model` = o
# proprio nome (OpenAI usa o nome canonico).
class UnknownEmbeddingModelError(Exception):
    def __init__(self, model: str) -> None:
        self.model = model
        super().__init__(f"modelo de embedding desconhecido: {model}")


EMBEDDING_MODELS: dict[str, str] = {
    "text-embedding-3-small": "openai",
    "text-embedding-3-large": "openai",
}


def resolve_embedding(model_field: str) -> ModelSpec:
    provider = EMBEDDING_MODELS.get(model_field)
    if provider is None:
        raise UnknownEmbeddingModelError(model_field)
    return ModelSpec(model=model_field, provider=provider, remote_model=model_field)


def _expand(models: list[str]) -> list[ModelSpec]:
    return [spec for m in models if m in MODEL_ROUTES for spec in MODEL_ROUTES[m]]


def resolve_candidates(model_field: str, tenant_id: str, settings: Settings) -> list[ModelSpec]:
    # 1) tier (com override por tenant)
    if model_field in TIERS:
        override = settings.tenant_tier_overrides.get(tenant_id, {}).get(model_field)
        return _expand(override) if override else _expand(TIERS[model_field])

    # 2) "provider/model" explicito — particiona na PRIMEIRA barra, entao IDs
    # OpenRouter com vendor ("openrouter/anthropic/claude-x") funcionam. Modelo
    # fora do registry: preco cai no default conservador de pricing.py.
    if "/" in model_field:
        provider, _, remote = model_field.partition("/")
        if provider not in PROVIDER_NAMES:
            raise UnknownModelError(model_field)
        return [ModelSpec(model=remote, provider=provider, remote_model=remote)]

    # 3) modelo canonico do registry → todas as rotas dele
    routes = MODEL_ROUTES.get(model_field)
    if routes is None:
        raise UnknownModelError(model_field)
    return list(routes)
