"""Configuracao env-driven do servico de IA (F1-T1).

Chaves de provedor NUNCA aparecem em repr/log: ProviderSettings redige a chave.
Valores monetarios internos sao micro-USD inteiros (1 USD = 1_000_000) para
contadores atomicos no Redis sem drift de float.
"""

import json
import os
import secrets
from dataclasses import dataclass, field

from ai.mcp.catalog import McpServerConfig, load_catalog

MICRO_USD = 1_000_000

# "openrouter" e agregador (OpenAI-compatible): da acesso a Anthropic/Google/
# DeepSeek/GLM/etc com uma unica chave. Os provedores nativos continuam
# existindo — com chave propria configurada, a rota nativa tem prioridade.
PROVIDER_NAMES = ("openai", "anthropic", "gemini", "deepseek", "glm", "openrouter")

_KEY_ENV = {
    "openai": "OPENAI_API_KEY",
    "anthropic": "ANTHROPIC_API_KEY",
    "gemini": "GEMINI_API_KEY",
    "deepseek": "DEEPSEEK_API_KEY",
    "glm": "GLM_API_KEY",
    "openrouter": "OPENROUTER_API_KEY",
}

# base_url None = default do SDK. Gemini/DeepSeek/GLM/OpenRouter expoem
# endpoints OpenAI-compatible; overrides via {PROVIDER}_BASE_URL.
_DEFAULT_BASE_URLS: dict[str, str | None] = {
    "openai": None,
    "anthropic": None,
    "gemini": "https://generativelanguage.googleapis.com/v1beta/openai/",
    "deepseek": "https://api.deepseek.com/v1",
    "glm": "https://api.z.ai/api/paas/v4",
    "openrouter": "https://openrouter.ai/api/v1",
}


@dataclass(frozen=True)
class ProviderSettings:
    name: str
    api_key: str | None
    base_url: str | None

    @property
    def available(self) -> bool:
        return bool(self.api_key)

    def __repr__(self) -> str:  # nunca vazar a chave em log/trace de erro
        return (
            f"ProviderSettings(name={self.name!r}, api_key="
            f"{'***' if self.api_key else None}, base_url={self.base_url!r})"
        )


@dataclass(frozen=True)
class Settings:
    providers: dict[str, ProviderSettings]
    session_cap_micro_usd: int
    tenant_monthly_cap_micro_usd: int
    redis_url: str
    # {tenantId: {tier: [model, ...]}} — override da cadeia de roteamento
    tenant_tier_overrides: dict[str, dict[str, list[str]]]
    # Catalogo estatico de servers MCP de terceiro (F1-T5). Default vazio =
    # feature desligada.
    mcp_servers: dict[str, McpServerConfig] = field(default_factory=dict)
    # redirect_uri fixo do fluxo OAuth do MCP (o AS redireciona pra ca no callback).
    mcp_redirect_uri: str | None = None
    # --- Servers MCP de 1a parte (F1-T6): CRM interno + Meta + Runrun.it ---
    # URL base do apps/api, consumida pelo server MCP do CRM (services/ai NAO
    # acessa Postgres direto — so via HTTP no endpoint interno do apps/api).
    api_base_url: str = "http://localhost:3000"
    # Segredo compartilhado com o InternalServiceGuard do apps/api (cruza rede
    # de verdade — sem default seguro; None = as chamadas ao CRM falham
    # fechado com HTTP 401 do apps/api, nunca abrem por omissao).
    internal_service_token: str | None = None
    # Bearer do salto McpHost -> nosso app interno (ASGI, nunca sai por um
    # socket real) — pode ter default gerado no processo, pois nunca cruza
    # rede de verdade.
    internal_mcp_token: str = field(default_factory=lambda: secrets.token_urlsafe(32))
    # TTL do cache Redis de respostas do Meta/Runrun.it (reduz chamada repetida).
    mcp_cache_ttl_seconds: int = 300
    # --- Agente "Explain this metric" (F2-T11) ---
    # Cost cap POR EXPLICACAO (guardrail obrigatorio do run, nao do tenant).
    explain_metric_cost_cap_usd: float = 0.10
    # TTL do cache do resultado da explicacao (0 = sem cache).
    explain_metric_cache_ttl_seconds: int = 900
    explain_metric_model: str = "balanced"
    # --- Agente "automation_parser" (F3-T4) ---
    # Cost cap POR PARSE (guardrail do run). O parse e barato: uma frase -> spec.
    automation_parser_cost_cap_usd: float = 0.05
    automation_parser_model: str = "balanced"


def _usd_env_to_micro(env_name: str, default_usd: str) -> int:
    return round(float(os.environ.get(env_name) or default_usd) * MICRO_USD)


def _parse_tier_overrides(raw: str | None) -> dict[str, dict[str, list[str]]]:
    if not raw:
        return {}
    parsed = json.loads(raw)
    if not isinstance(parsed, dict):
        raise ValueError("AI_TENANT_TIER_OVERRIDES deve ser um objeto JSON")
    return parsed


def load_settings() -> Settings:
    providers = {
        name: ProviderSettings(
            name=name,
            api_key=os.environ.get(_KEY_ENV[name]) or None,
            base_url=os.environ.get(f"{name.upper()}_BASE_URL") or _DEFAULT_BASE_URLS[name],
        )
        for name in PROVIDER_NAMES
    }
    return Settings(
        providers=providers,
        # Defaults conservadores decididos no plano (🔒 F1-T1): $1/sessao,
        # $25/tenant-mes. Ajustaveis por env; por-tenant via Redis
        # ai:cap:tenant:{id} (ver costs.py).
        session_cap_micro_usd=_usd_env_to_micro("AI_COST_CAP_SESSION_USD", "1.00"),
        tenant_monthly_cap_micro_usd=_usd_env_to_micro("AI_COST_CAP_TENANT_MONTHLY_USD", "25.00"),
        redis_url=os.environ.get("REDIS_URL") or "redis://localhost:6379",
        tenant_tier_overrides=_parse_tier_overrides(os.environ.get("AI_TENANT_TIER_OVERRIDES")),
        mcp_servers=load_catalog(os.environ.get("AI_MCP_SERVERS")),
        mcp_redirect_uri=os.environ.get("AI_MCP_REDIRECT_URI") or None,
        api_base_url=os.environ.get("API_BASE_URL") or "http://localhost:3000",
        internal_service_token=os.environ.get("INTERNAL_SERVICE_TOKEN") or None,
        internal_mcp_token=os.environ.get("AI_INTERNAL_MCP_TOKEN") or secrets.token_urlsafe(32),
        mcp_cache_ttl_seconds=int(os.environ.get("AI_MCP_CACHE_TTL_SECONDS") or "300"),
        explain_metric_cost_cap_usd=float(
            os.environ.get("AI_EXPLAIN_METRIC_COST_CAP_USD") or "0.10"
        ),
        explain_metric_cache_ttl_seconds=int(
            os.environ.get("AI_EXPLAIN_METRIC_CACHE_TTL_SECONDS") or "900"
        ),
        explain_metric_model=os.environ.get("AI_EXPLAIN_METRIC_MODEL") or "balanced",
        automation_parser_cost_cap_usd=float(
            os.environ.get("AI_AUTOMATION_PARSER_COST_CAP_USD") or "0.05"
        ),
        automation_parser_model=os.environ.get("AI_AUTOMATION_PARSER_MODEL") or "balanced",
    )
