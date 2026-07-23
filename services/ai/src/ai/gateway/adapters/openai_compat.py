"""Adapter para provedores com API OpenAI-compatible.

Cobre OpenAI, DeepSeek, GLM e Gemini (todos expoem chat/completions no formato
OpenAI) — um unico codigo, instanciado por provedor com base_url/chave
proprias. `include_usage_option` liga stream_options={"include_usage": true}
(OpenAI/DeepSeek); os demais ja mandam usage no ultimo chunk por padrao, e se
nao mandarem o gateway estima tokens localmente (nunca cobra zero).
"""

from collections.abc import AsyncIterator

import openai
from openai import AsyncOpenAI

from ai.gateway.adapters.base import (
    ChatParams,
    CompletionResult,
    EmbeddingResult,
    ProviderAuthError,
    ProviderBadRequest,
    ProviderError,
    ProviderRateLimited,
    ProviderUnavailable,
    StreamEnd,
    TextDelta,
    estimate_tokens,
)
from ai.gateway.schemas import ChatMessage, FinishReason, FunctionCall, NamedToolChoice, ToolCall

_DEFAULT_TIMEOUT_SECONDS = 120.0

_FINISH_REASON_MAP: dict[str, FinishReason] = {
    "stop": "stop",
    "length": "length",
    "content_filter": "content_filter",
    "tool_calls": "tool_calls",
}


def _map_error(provider: str, error: Exception) -> ProviderError:
    # 🔒 detail NUNCA inclui o corpo da resposta do provedor (pode ecoar
    # credencial/payload) — so classe do erro e status.
    if isinstance(error, openai.APITimeoutError | openai.APIConnectionError):
        return ProviderUnavailable(provider, "timeout/erro de conexao")
    if isinstance(error, openai.RateLimitError):
        return ProviderRateLimited(provider, "rate limit (429)")
    if isinstance(error, openai.AuthenticationError | openai.PermissionDeniedError):
        return ProviderAuthError(provider, "chave invalida ou sem permissao")
    if isinstance(error, openai.NotFoundError):
        return ProviderUnavailable(provider, "modelo nao encontrado no provedor")
    if isinstance(error, openai.BadRequestError | openai.UnprocessableEntityError):
        return ProviderBadRequest(provider, "request rejeitado pelo provedor")
    if isinstance(error, openai.APIStatusError):
        return ProviderUnavailable(provider, f"erro {error.status_code} do provedor")
    return ProviderUnavailable(provider, f"erro inesperado: {type(error).__name__}")


def _finish_reason(raw: str | None) -> FinishReason:
    return _FINISH_REASON_MAP.get(raw or "stop", "stop")


def _serialize_message(m: ChatMessage) -> dict:
    """Mensagem do gateway → payload OpenAI. Preserva tool_calls (assistant) e
    tool_call_id (tool); content ausente vira None explicito (aceito quando ha
    tool_calls)."""
    msg: dict = {"role": m.role}
    if m.content is not None or not m.tool_calls:
        msg["content"] = m.content
    if m.tool_calls:
        msg["tool_calls"] = [tc.model_dump() for tc in m.tool_calls]
    if m.tool_call_id is not None:
        msg["tool_call_id"] = m.tool_call_id
    return msg


def _tool_choice_payload(choice: object) -> object:
    return choice.model_dump() if isinstance(choice, NamedToolChoice) else choice


def _parse_tool_calls(message: object) -> tuple[ToolCall, ...] | None:
    """Resposta do SDK OpenAI → tuple uniforme de ToolCall (ou None)."""
    raw = getattr(message, "tool_calls", None)
    if not raw:
        return None
    return tuple(
        ToolCall(
            id=tc.id,
            function=FunctionCall(name=tc.function.name, arguments=tc.function.arguments),
        )
        for tc in raw
    )


class OpenAICompatAdapter:
    def __init__(
        self,
        provider: str,
        api_key: str,
        base_url: str | None,
        *,
        include_usage_option: bool = False,
        timeout_seconds: float = _DEFAULT_TIMEOUT_SECONDS,
    ) -> None:
        self.provider = provider
        self._include_usage_option = include_usage_option
        self._client = AsyncOpenAI(
            api_key=api_key,
            base_url=base_url,
            timeout=timeout_seconds,
            max_retries=0,  # retry/fallback e responsabilidade do roteador
        )

    def _request_kwargs(self, model: str, params: ChatParams) -> dict:
        kwargs: dict = {
            "model": model,
            "messages": [_serialize_message(m) for m in params.messages],
        }
        if params.max_tokens is not None:
            kwargs["max_tokens"] = params.max_tokens
        if params.temperature is not None:
            kwargs["temperature"] = params.temperature
        if params.top_p is not None:
            kwargs["top_p"] = params.top_p
        if params.stop is not None:
            kwargs["stop"] = params.stop
        if params.tools is not None:
            kwargs["tools"] = [t.model_dump() for t in params.tools]
        if params.tool_choice is not None:
            kwargs["tool_choice"] = _tool_choice_payload(params.tool_choice)
        return kwargs

    async def complete(self, model: str, params: ChatParams) -> CompletionResult:
        try:
            response = await self._client.chat.completions.create(
                **self._request_kwargs(model, params)
            )
        except Exception as error:
            raise _map_error(self.provider, error) from None
        choice = response.choices[0]
        text = choice.message.content or ""
        tool_calls = _parse_tool_calls(choice.message)
        usage = response.usage
        if usage is not None:
            prompt_tokens, completion_tokens = usage.prompt_tokens, usage.completion_tokens
            estimated = False
        else:
            prompt_tokens = sum(estimate_tokens(m.content or "") for m in params.messages)
            completion_tokens = estimate_tokens(text)
            estimated = True
        return CompletionResult(
            text=text,
            finish_reason=_finish_reason(choice.finish_reason),
            prompt_tokens=prompt_tokens,
            completion_tokens=completion_tokens,
            usage_estimated=estimated,
            tool_calls=tool_calls,
        )

    async def embed(self, model: str, inputs: list[str]) -> EmbeddingResult:
        try:
            response = await self._client.embeddings.create(model=model, input=inputs)
        except Exception as error:
            raise _map_error(self.provider, error) from None
        # A API devolve os embeddings possivelmente fora de ordem; reordena por index.
        ordered = sorted(response.data, key=lambda d: d.index)
        embeddings = [list(d.embedding) for d in ordered]
        usage = response.usage
        if usage is not None:
            prompt_tokens, estimated = usage.prompt_tokens, False
        else:
            prompt_tokens = sum(estimate_tokens(text) for text in inputs)
            estimated = True
        return EmbeddingResult(
            embeddings=embeddings, prompt_tokens=prompt_tokens, usage_estimated=estimated
        )

    async def stream(self, model: str, params: ChatParams) -> AsyncIterator[TextDelta | StreamEnd]:
        kwargs = self._request_kwargs(model, params)
        kwargs["stream"] = True
        if self._include_usage_option:
            kwargs["stream_options"] = {"include_usage": True}

        finish: FinishReason = "stop"
        collected: list[str] = []
        prompt_tokens: int | None = None
        completion_tokens: int | None = None
        try:
            response = await self._client.chat.completions.create(**kwargs)
            async for chunk in response:
                if chunk.usage is not None:
                    prompt_tokens = chunk.usage.prompt_tokens
                    completion_tokens = chunk.usage.completion_tokens
                if not chunk.choices:
                    continue  # chunk final so-de-usage (stream_options)
                choice = chunk.choices[0]
                if choice.finish_reason is not None:
                    finish = _finish_reason(choice.finish_reason)
                delta = choice.delta.content
                if delta:
                    collected.append(delta)
                    yield TextDelta(delta)
        except Exception as error:
            raise _map_error(self.provider, error) from None

        if prompt_tokens is None or completion_tokens is None:
            prompt_tokens = sum(estimate_tokens(m.content or "") for m in params.messages)
            completion_tokens = estimate_tokens("".join(collected))
            estimated = True
        else:
            estimated = False
        yield StreamEnd(
            finish_reason=finish,
            prompt_tokens=prompt_tokens,
            completion_tokens=completion_tokens,
            usage_estimated=estimated,
        )
