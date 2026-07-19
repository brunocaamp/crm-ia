"""Protocolo de adapter de provedor + taxonomia de erros do gateway.

Adicionar um provedor = instanciar OpenAICompatAdapter com outra base_url
(se o provedor for OpenAI-compatible) ou implementar este protocolo.

Regra de ouro (🔒): mensagens destes erros NUNCA carregam o corpo cru da
resposta do provedor nem headers — so provedor, status e uma descricao curta.
O corpo cru pode conter eco de credencial/payload e vaza em log/response.
"""

from collections.abc import AsyncIterator
from dataclasses import dataclass
from typing import Literal, Protocol

from ai.gateway.schemas import ChatMessage, FinishReason


@dataclass(frozen=True)
class ChatParams:
    messages: list[ChatMessage]
    max_tokens: int | None
    temperature: float | None
    top_p: float | None
    stop: str | list[str] | None


@dataclass(frozen=True)
class CompletionResult:
    text: str
    finish_reason: FinishReason
    prompt_tokens: int
    completion_tokens: int
    # True quando o provedor nao devolveu usage e os tokens sao estimativa
    # local (chars/4) — o custo derivado e aproximado, nunca zero.
    usage_estimated: bool = False


@dataclass(frozen=True)
class TextDelta:
    text: str


@dataclass(frozen=True)
class StreamEnd:
    finish_reason: FinishReason
    prompt_tokens: int
    completion_tokens: int
    usage_estimated: bool = False


StreamEvent = TextDelta | StreamEnd


class ProviderError(Exception):
    """Erro de provedor ja classificado. `retryable` decide se o roteador
    tenta o proximo candidato da cadeia (fallback)."""

    retryable: bool = True

    def __init__(self, provider: str, detail: str) -> None:
        self.provider = provider
        self.detail = detail
        super().__init__(f"[{provider}] {detail}")


class ProviderUnavailable(ProviderError):
    """Timeout, erro de conexao ou 5xx — candidato a fallback."""

    retryable = True


class ProviderRateLimited(ProviderError):
    """429 do provedor — candidato a fallback."""

    retryable = True


class ProviderAuthError(ProviderError):
    """401/403 (chave invalida/sem permissao) — pula para o proximo provedor;
    a chave ruim e problema DESTE provedor, nao do request."""

    retryable = True


class ProviderBadRequest(ProviderError):
    """400/422 — request invalido; fallback nao ajuda (erro do chamador)."""

    retryable = False


ProviderName = Literal["openai", "anthropic", "gemini", "deepseek", "glm"]


class ProviderAdapter(Protocol):
    provider: str

    async def complete(self, model: str, params: ChatParams) -> CompletionResult: ...

    def stream(self, model: str, params: ChatParams) -> AsyncIterator[StreamEvent]: ...


def estimate_tokens(text: str) -> int:
    """Fallback conservador quando o provedor nao devolve usage: ~4 chars por
    token (heuristica ampla p/ ingles/pt). Nunca retorna zero p/ texto nao-vazio."""
    return max(1, len(text) // 4) if text else 0
