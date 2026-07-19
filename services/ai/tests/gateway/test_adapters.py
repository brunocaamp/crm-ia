"""Traducao dos adapters com SDKs mockados (sem rede)."""

from collections.abc import AsyncIterator
from types import SimpleNamespace
from unittest.mock import AsyncMock

import anthropic
import httpx
import openai
import pytest

from ai.gateway.adapters.anthropic_ import AnthropicAdapter
from ai.gateway.adapters.base import (
    ChatParams,
    ProviderBadRequest,
    ProviderRateLimited,
    ProviderUnavailable,
    StreamEnd,
    TextDelta,
)
from ai.gateway.adapters.openai_compat import OpenAICompatAdapter
from ai.gateway.schemas import ChatMessage

pytestmark = pytest.mark.anyio

PARAMS = ChatParams(
    messages=[
        ChatMessage(role="system", content="seja util"),
        ChatMessage(role="user", content="oi"),
    ],
    max_tokens=None,
    temperature=1.5,
    top_p=None,
    stop="FIM",
)


def _sdk_error(cls: type, status: int) -> Exception:
    request = httpx.Request("POST", "https://api.test/v1/x")
    response = httpx.Response(status, request=request)
    return cls("proibido citar corpo", response=response, body=None)


# ---------------------------------------------------------------- OpenAI-compat


def _openai_adapter() -> OpenAICompatAdapter:
    return OpenAICompatAdapter("openai", "sk-fake", None, include_usage_option=True)


async def test_openai_compat_complete_maps_usage_and_finish() -> None:
    adapter = _openai_adapter()
    fake_response = SimpleNamespace(
        choices=[
            SimpleNamespace(message=SimpleNamespace(content="resposta"), finish_reason="length")
        ],
        usage=SimpleNamespace(prompt_tokens=7, completion_tokens=3),
    )
    adapter._client = SimpleNamespace(
        chat=SimpleNamespace(
            completions=SimpleNamespace(create=AsyncMock(return_value=fake_response))
        )
    )
    result = await adapter.complete("gpt-4o", PARAMS)
    assert result.text == "resposta"
    assert result.finish_reason == "length"
    assert (result.prompt_tokens, result.completion_tokens) == (7, 3)
    assert result.usage_estimated is False


async def test_openai_compat_estimates_tokens_when_usage_missing() -> None:
    adapter = _openai_adapter()
    fake_response = SimpleNamespace(
        choices=[SimpleNamespace(message=SimpleNamespace(content="x" * 40), finish_reason="stop")],
        usage=None,
    )
    adapter._client = SimpleNamespace(
        chat=SimpleNamespace(
            completions=SimpleNamespace(create=AsyncMock(return_value=fake_response))
        )
    )
    result = await adapter.complete("gpt-4o", PARAMS)
    assert result.usage_estimated is True
    assert result.completion_tokens == 10  # 40 chars / 4
    assert result.prompt_tokens > 0  # estimado das mensagens, nunca zero


async def test_openai_compat_maps_sdk_errors() -> None:
    adapter = _openai_adapter()
    cases = [
        (_sdk_error(openai.RateLimitError, 429), ProviderRateLimited),
        (_sdk_error(openai.BadRequestError, 400), ProviderBadRequest),
        (_sdk_error(openai.InternalServerError, 500), ProviderUnavailable),
    ]
    for sdk_error, expected in cases:
        adapter._client = SimpleNamespace(
            chat=SimpleNamespace(
                completions=SimpleNamespace(create=AsyncMock(side_effect=sdk_error))
            )
        )
        with pytest.raises(expected):
            await adapter.complete("gpt-4o", PARAMS)


async def test_openai_compat_stream_normalizes_chunks() -> None:
    adapter = _openai_adapter()

    def chunk(content: str | None, finish: str | None = None, usage=None):
        choices = []
        if content is not None or finish is not None:
            choices = [
                SimpleNamespace(delta=SimpleNamespace(content=content), finish_reason=finish)
            ]
        return SimpleNamespace(usage=usage, choices=choices)

    async def fake_stream() -> AsyncIterator:
        yield chunk("ol")
        yield chunk("a!", finish="stop")
        yield chunk(None, usage=SimpleNamespace(prompt_tokens=5, completion_tokens=2))

    adapter._client = SimpleNamespace(
        chat=SimpleNamespace(
            completions=SimpleNamespace(create=AsyncMock(return_value=fake_stream()))
        )
    )
    events = [event async for event in adapter.stream("gpt-4o", PARAMS)]
    assert events[:2] == [TextDelta("ol"), TextDelta("a!")]
    end = events[-1]
    assert isinstance(end, StreamEnd)
    assert (end.prompt_tokens, end.completion_tokens) == (5, 2)
    assert end.finish_reason == "stop"
    assert end.usage_estimated is False


# ------------------------------------------------------------------- Anthropic


def _anthropic_adapter() -> AnthropicAdapter:
    return AnthropicAdapter(api_key="sk-ant-fake")


def test_anthropic_request_translation() -> None:
    adapter = _anthropic_adapter()
    kwargs = adapter._request_kwargs("claude-sonnet-4-5", PARAMS)
    # system sai do array e vira parametro proprio
    assert kwargs["system"] == "seja util"
    assert kwargs["messages"] == [{"role": "user", "content": "oi"}]
    # max_tokens e obrigatorio no Anthropic — default proprio quando ausente
    assert kwargs["max_tokens"] == 4096
    # temperatura OpenAI (0..2) normalizada para o teto Anthropic (0..1)
    assert kwargs["temperature"] == 1.0
    # stop string vira stop_sequences lista
    assert kwargs["stop_sequences"] == ["FIM"]


async def test_anthropic_complete_maps_response() -> None:
    adapter = _anthropic_adapter()
    fake_response = SimpleNamespace(
        content=[SimpleNamespace(type="text", text="resposta nativa")],
        usage=SimpleNamespace(input_tokens=9, output_tokens=4),
        stop_reason="max_tokens",
    )
    adapter._client = SimpleNamespace(
        messages=SimpleNamespace(create=AsyncMock(return_value=fake_response))
    )
    result = await adapter.complete("claude-sonnet-4-5", PARAMS)
    assert result.text == "resposta nativa"
    assert result.finish_reason == "length"  # max_tokens -> length
    assert (result.prompt_tokens, result.completion_tokens) == (9, 4)


async def test_anthropic_maps_sdk_errors() -> None:
    adapter = _anthropic_adapter()
    adapter._client = SimpleNamespace(
        messages=SimpleNamespace(
            create=AsyncMock(side_effect=_sdk_error(anthropic.RateLimitError, 429))
        )
    )
    with pytest.raises(ProviderRateLimited):
        await adapter.complete("claude-sonnet-4-5", PARAMS)


async def test_anthropic_stream_normalizes_events() -> None:
    adapter = _anthropic_adapter()

    class FakeStreamCM:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return False

        @property
        def text_stream(self):
            async def gen():
                yield "oi "
                yield "mundo"

            return gen()

        async def get_final_message(self):
            return SimpleNamespace(
                usage=SimpleNamespace(input_tokens=11, output_tokens=6),
                stop_reason="end_turn",
            )

    adapter._client = SimpleNamespace(
        messages=SimpleNamespace(stream=lambda **kwargs: FakeStreamCM())
    )
    events = [event async for event in adapter.stream("claude-sonnet-4-5", PARAMS)]
    assert events[:2] == [TextDelta("oi "), TextDelta("mundo")]
    end = events[-1]
    assert isinstance(end, StreamEnd)
    assert (end.prompt_tokens, end.completion_tokens) == (11, 6)
    assert end.finish_reason == "stop"
