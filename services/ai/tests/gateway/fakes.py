"""Fakes compartilhados dos testes do gateway (sem rede, sem provedor real)."""

from collections.abc import AsyncIterator

from ai.config import MICRO_USD, PROVIDER_NAMES, ProviderSettings, Settings
from ai.gateway.adapters.base import (
    ChatParams,
    CompletionResult,
    EmbeddingResult,
    ProviderError,
    StreamEnd,
    TextDelta,
)

# Valor que NUNCA pode aparecer em resposta/erro do gateway (teste de redacao).
FAKE_KEY = "sk-test-SEGREDO-NUNCA-VAZAR-8f3a"

TENANT = "11111111-1111-4111-8111-111111111111"


def make_settings(
    *,
    session_cap_usd: float = 1.0,
    tenant_cap_usd: float = 25.0,
    overrides: dict | None = None,
) -> Settings:
    return Settings(
        providers={
            name: ProviderSettings(name=name, api_key=FAKE_KEY, base_url=None)
            for name in PROVIDER_NAMES
        },
        session_cap_micro_usd=round(session_cap_usd * MICRO_USD),
        tenant_monthly_cap_micro_usd=round(tenant_cap_usd * MICRO_USD),
        redis_url="redis://fake",
        tenant_tier_overrides=overrides or {},
    )


class FakeAdapter:
    """Adapter controlavel: responde texto fixo, falha com o erro dado, ou
    reproduz um `script` de respostas em sequencia (F1-T4, p/ scriptar turnos
    de agente com tool_calls). Esgotado o script, repete o ultimo item — assim
    um loop infinito e testavel sem script gigante."""

    def __init__(
        self,
        provider: str,
        *,
        text: str = "ola do fake",
        fail_with: ProviderError | None = None,
        prompt_tokens: int = 100,
        completion_tokens: int = 50,
        script: list[CompletionResult | ProviderError] | None = None,
    ) -> None:
        self.provider = provider
        self.text = text
        self.fail_with = fail_with
        self.prompt_tokens = prompt_tokens
        self.completion_tokens = completion_tokens
        self.calls = 0
        # ultimo ID remoto recebido — prova qual rota/traducao foi usada
        self.last_model: str | None = None
        self._script = list(script) if script is not None else None
        self._last_item: CompletionResult | ProviderError | None = None
        # historico de ChatParams recebidos — prova de tools/round-trip do loop
        self.params_history: list[ChatParams] = []

    async def complete(self, model: str, params: ChatParams) -> CompletionResult:
        self.calls += 1
        self.last_model = model
        self.params_history.append(params)
        if self._script is not None:
            item = self._script.pop(0) if self._script else self._last_item
            self._last_item = item
            if isinstance(item, ProviderError):
                raise item
            assert item is not None  # script vazio sem item previo e erro de teste
            return item
        if self.fail_with is not None:
            raise self.fail_with
        return CompletionResult(
            text=self.text,
            finish_reason="stop",
            prompt_tokens=self.prompt_tokens,
            completion_tokens=self.completion_tokens,
        )

    async def stream(self, model: str, params: ChatParams) -> AsyncIterator[TextDelta | StreamEnd]:
        self.calls += 1
        self.last_model = model
        if self.fail_with is not None:
            raise self.fail_with
        half = len(self.text) // 2
        yield TextDelta(self.text[:half])
        yield TextDelta(self.text[half:])
        yield StreamEnd(
            finish_reason="stop",
            prompt_tokens=self.prompt_tokens,
            completion_tokens=self.completion_tokens,
        )

    async def embed(self, model: str, inputs: list[str]) -> EmbeddingResult:
        self.calls += 1
        self.last_model = model
        if self.fail_with is not None:
            raise self.fail_with
        # vetor determinístico curto (dimensao irrelevante pro gateway).
        return EmbeddingResult(
            embeddings=[[0.1, 0.2, 0.3] for _ in inputs],
            prompt_tokens=self.prompt_tokens,
        )
