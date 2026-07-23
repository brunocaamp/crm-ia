"""Adapter nativo Anthropic (SDK oficial, nao a camada OpenAI-compat).

Traducoes que provam que a abstracao do gateway aguenta um formato realmente
diferente: system sai do array de mensagens (vira parametro), max_tokens e
obrigatorio (default proprio), stop vira stop_sequences, usage e
input/output_tokens e o stream tem eventos proprios.
"""

import json
from collections.abc import AsyncIterator

import anthropic
from anthropic import AsyncAnthropic

from ai.gateway.adapters.base import (
    ChatParams,
    CompletionResult,
    ProviderAuthError,
    ProviderBadRequest,
    ProviderError,
    ProviderRateLimited,
    ProviderUnavailable,
    StreamEnd,
    TextDelta,
)
from ai.gateway.schemas import (
    ChatMessage,
    FinishReason,
    FunctionCall,
    NamedToolChoice,
    ToolCall,
    ToolChoice,
    ToolDef,
)

_DEFAULT_TIMEOUT_SECONDS = 120.0
# Anthropic exige max_tokens; quando o chamador nao manda, usamos um teto
# proprio (tambem limita o dano de um request sem limite explicito).
_DEFAULT_MAX_TOKENS = 4096

_STOP_REASON_MAP: dict[str, FinishReason] = {
    "end_turn": "stop",
    "stop_sequence": "stop",
    "max_tokens": "length",
    "refusal": "content_filter",
    "tool_use": "tool_calls",
}


def _safe_json_loads(raw: str) -> dict:
    # O gateway e o UNICO produtor destes arguments (sempre JSON valido); o
    # fallback e defensivo para nunca quebrar a montagem do historico.
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError:
        return {}
    return parsed if isinstance(parsed, dict) else {}


def _map_tool_choice(choice: ToolChoice) -> dict | None:
    """OpenAI-style → Anthropic. "none" retorna None (o caller nao envia tools)."""
    if isinstance(choice, NamedToolChoice):
        return {"type": "tool", "name": choice.function["name"]}
    if choice == "auto":
        return {"type": "auto"}
    if choice == "required":
        return {"type": "any"}
    return None  # "none"


def _tools_payload(tools: list[ToolDef]) -> list[dict]:
    return [
        {
            "name": t.function.name,
            "description": t.function.description,
            "input_schema": t.function.parameters,
        }
        for t in tools
    ]


def _build_conversation(messages: list[ChatMessage]) -> list[dict]:
    """Historico OpenAI-style → mensagens Anthropic.

    Regra dura da API: todo bloco tool_use de um turno assistant exige os
    tool_result correspondentes na PROXIMA mensagem user, e resultados de
    varias tools do mesmo turno vao TODOS na mesma mensagem user. Por isso
    mensagens role="tool" consecutivas sao coalescidas num unico user.
    """
    conversation: list[dict] = []
    pending_results: list[dict] = []

    def flush_results() -> None:
        nonlocal pending_results
        if pending_results:
            conversation.append({"role": "user", "content": pending_results})
            pending_results = []

    for m in messages:
        if m.role == "system":
            continue
        if m.role == "tool":
            pending_results.append(
                {
                    "type": "tool_result",
                    "tool_use_id": m.tool_call_id,
                    "content": m.content or "",
                }
            )
            continue
        flush_results()
        if m.role == "assistant" and m.tool_calls:
            blocks: list[dict] = []
            if m.content:
                blocks.append({"type": "text", "text": m.content})
            blocks.extend(
                {
                    "type": "tool_use",
                    "id": tc.id,
                    "name": tc.function.name,
                    "input": _safe_json_loads(tc.function.arguments),
                }
                for tc in m.tool_calls
            )
            conversation.append({"role": "assistant", "content": blocks})
        else:
            conversation.append({"role": m.role, "content": m.content or ""})

    flush_results()
    return conversation


def _map_error(provider: str, error: Exception) -> ProviderError:
    # 🔒 mesmo contrato do openai_compat: nunca ecoar corpo de resposta.
    if isinstance(error, anthropic.APITimeoutError | anthropic.APIConnectionError):
        return ProviderUnavailable(provider, "timeout/erro de conexao")
    if isinstance(error, anthropic.RateLimitError):
        return ProviderRateLimited(provider, "rate limit (429)")
    if isinstance(error, anthropic.AuthenticationError | anthropic.PermissionDeniedError):
        return ProviderAuthError(provider, "chave invalida ou sem permissao")
    if isinstance(error, anthropic.NotFoundError):
        return ProviderUnavailable(provider, "modelo nao encontrado no provedor")
    if isinstance(error, anthropic.BadRequestError | anthropic.UnprocessableEntityError):
        return ProviderBadRequest(provider, "request rejeitado pelo provedor")
    if isinstance(error, anthropic.APIStatusError):
        return ProviderUnavailable(provider, f"erro {error.status_code} do provedor")
    return ProviderUnavailable(provider, f"erro inesperado: {type(error).__name__}")


def _finish_reason(raw: str | None) -> FinishReason:
    return _STOP_REASON_MAP.get(raw or "end_turn", "stop")


class AnthropicAdapter:
    provider = "anthropic"

    def __init__(
        self,
        api_key: str,
        base_url: str | None = None,
        *,
        timeout_seconds: float = _DEFAULT_TIMEOUT_SECONDS,
    ) -> None:
        kwargs: dict = {"api_key": api_key, "timeout": timeout_seconds, "max_retries": 0}
        if base_url:
            kwargs["base_url"] = base_url
        self._client = AsyncAnthropic(**kwargs)

    def _request_kwargs(self, model: str, params: ChatParams) -> dict:
        system_parts = [m.content for m in params.messages if m.role == "system" and m.content]
        kwargs: dict = {
            "model": model,
            "messages": _build_conversation(params.messages),
            "max_tokens": params.max_tokens or _DEFAULT_MAX_TOKENS,
        }
        if system_parts:
            kwargs["system"] = "\n\n".join(system_parts)
        if params.temperature is not None:
            # Anthropic aceita 0..1; OpenAI 0..2 — normaliza o excedente.
            kwargs["temperature"] = min(params.temperature, 1.0)
        if params.top_p is not None:
            kwargs["top_p"] = params.top_p
        if params.stop is not None:
            kwargs["stop_sequences"] = (
                [params.stop] if isinstance(params.stop, str) else params.stop
            )
        # tool_choice "none" → nao envia tools (nao dependemos de {"type":"none"}).
        if params.tools is not None and params.tool_choice != "none":
            kwargs["tools"] = _tools_payload(params.tools)
            if params.tool_choice is not None:
                mapped = _map_tool_choice(params.tool_choice)
                if mapped is not None:
                    kwargs["tool_choice"] = mapped
        return kwargs

    async def complete(self, model: str, params: ChatParams) -> CompletionResult:
        try:
            response = await self._client.messages.create(**self._request_kwargs(model, params))
        except Exception as error:
            raise _map_error(self.provider, error) from None
        text = "".join(block.text for block in response.content if block.type == "text")
        tool_calls = tuple(
            ToolCall(
                id=block.id,
                function=FunctionCall(name=block.name, arguments=json.dumps(block.input)),
            )
            for block in response.content
            if block.type == "tool_use"
        )
        return CompletionResult(
            text=text,
            finish_reason=_finish_reason(response.stop_reason),
            prompt_tokens=response.usage.input_tokens,
            completion_tokens=response.usage.output_tokens,
            tool_calls=tool_calls or None,
        )

    async def stream(self, model: str, params: ChatParams) -> AsyncIterator[TextDelta | StreamEnd]:
        try:
            async with self._client.messages.stream(**self._request_kwargs(model, params)) as s:
                async for text in s.text_stream:
                    yield TextDelta(text)
                final = await s.get_final_message()
        except Exception as error:
            raise _map_error(self.provider, error) from None
        yield StreamEnd(
            finish_reason=_finish_reason(final.stop_reason),
            prompt_tokens=final.usage.input_tokens,
            completion_tokens=final.usage.output_tokens,
        )
