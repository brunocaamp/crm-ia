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
from ai.gateway.schemas import (
    ChatMessage,
    FunctionCall,
    FunctionDef,
    NamedToolChoice,
    ToolCall,
    ToolDef,
)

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

_TOOL_DEF = ToolDef(
    function=FunctionDef(
        name="calc",
        description="calcula",
        parameters={"type": "object", "properties": {"x": {"type": "number"}}},
    )
)

# Historico com um turno de tool completo: assistant pede a tool, tool responde.
TOOL_PARAMS = ChatParams(
    messages=[
        ChatMessage(role="user", content="quanto e 2+2?"),
        ChatMessage(
            role="assistant",
            tool_calls=[
                ToolCall(id="call_1", function=FunctionCall(name="calc", arguments='{"x": 4}'))
            ],
        ),
        ChatMessage(role="tool", tool_call_id="call_1", content="4"),
        ChatMessage(role="tool", tool_call_id="call_2", content="8"),
    ],
    max_tokens=None,
    temperature=None,
    top_p=None,
    stop=None,
    tools=[_TOOL_DEF],
    tool_choice="required",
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


def test_openai_compat_sends_tools_and_serializes_tool_history() -> None:
    adapter = _openai_adapter()
    kwargs = adapter._request_kwargs("gpt-4o", TOOL_PARAMS)
    # tools + tool_choice repassados
    assert kwargs["tools"][0]["function"]["name"] == "calc"
    assert kwargs["tool_choice"] == "required"
    msgs = kwargs["messages"]
    # assistant so com tool_calls: content omitido (aceito pela API OpenAI)
    assert msgs[1]["role"] == "assistant"
    assert "content" not in msgs[1]
    assert msgs[1]["tool_calls"][0]["id"] == "call_1"
    # mensagens tool preservam role/tool_call_id (OpenAI nao coalesce)
    assert msgs[2] == {"role": "tool", "content": "4", "tool_call_id": "call_1"}
    assert msgs[3]["tool_call_id"] == "call_2"


def test_openai_compat_named_tool_choice_serialized() -> None:
    adapter = _openai_adapter()
    params = ChatParams(
        messages=[ChatMessage(role="user", content="oi")],
        max_tokens=None,
        temperature=None,
        top_p=None,
        stop=None,
        tools=[_TOOL_DEF],
        tool_choice=NamedToolChoice(function={"name": "calc"}),
    )
    kwargs = adapter._request_kwargs("gpt-4o", params)
    assert kwargs["tool_choice"] == {"type": "function", "function": {"name": "calc"}}


async def test_openai_compat_parses_tool_calls_response() -> None:
    adapter = _openai_adapter()
    tool_call = SimpleNamespace(
        id="call_9",
        function=SimpleNamespace(name="calc", arguments='{"x": 2}'),
    )
    fake_response = SimpleNamespace(
        choices=[
            SimpleNamespace(
                message=SimpleNamespace(content=None, tool_calls=[tool_call]),
                finish_reason="tool_calls",
            )
        ],
        usage=SimpleNamespace(prompt_tokens=7, completion_tokens=3),
    )
    adapter._client = SimpleNamespace(
        chat=SimpleNamespace(
            completions=SimpleNamespace(create=AsyncMock(return_value=fake_response))
        )
    )
    result = await adapter.complete("gpt-4o", TOOL_PARAMS)
    assert result.finish_reason == "tool_calls"
    assert result.text == ""
    assert result.tool_calls is not None
    [tc] = result.tool_calls
    assert (tc.id, tc.function.name, tc.function.arguments) == ("call_9", "calc", '{"x": 2}')


async def test_openai_compat_estimates_tokens_with_none_content() -> None:
    # Historico com assistant content=None (so tool_calls) nao pode quebrar a
    # estimativa quando o provedor nao devolve usage.
    adapter = _openai_adapter()
    fake_response = SimpleNamespace(
        choices=[
            SimpleNamespace(
                message=SimpleNamespace(content="ok", tool_calls=None), finish_reason="stop"
            )
        ],
        usage=None,
    )
    adapter._client = SimpleNamespace(
        chat=SimpleNamespace(
            completions=SimpleNamespace(create=AsyncMock(return_value=fake_response))
        )
    )
    result = await adapter.complete("gpt-4o", TOOL_PARAMS)
    assert result.usage_estimated is True
    assert result.prompt_tokens > 0  # nao explode com content None no historico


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


def test_anthropic_request_maps_tool_history() -> None:
    adapter = _anthropic_adapter()
    kwargs = adapter._request_kwargs("claude-sonnet-4-5", TOOL_PARAMS)
    # tools traduzidas para o shape Anthropic (input_schema)
    assert kwargs["tools"][0] == {
        "name": "calc",
        "description": "calcula",
        "input_schema": {"type": "object", "properties": {"x": {"type": "number"}}},
    }
    # "required" -> {"type": "any"}
    assert kwargs["tool_choice"] == {"type": "any"}
    msgs = kwargs["messages"]
    # user comum, depois assistant com bloco tool_use
    assert msgs[0] == {"role": "user", "content": "quanto e 2+2?"}
    assert msgs[1]["role"] == "assistant"
    assert msgs[1]["content"][0] == {
        "type": "tool_use",
        "id": "call_1",
        "name": "calc",
        "input": {"x": 4},
    }
    # REGRA DURA: as 2 mensagens tool consecutivas viram UM user com 2 tool_result
    assert msgs[2]["role"] == "user"
    results = msgs[2]["content"]
    assert [r["tool_use_id"] for r in results] == ["call_1", "call_2"]
    assert all(r["type"] == "tool_result" for r in results)


def test_anthropic_tool_choice_none_omits_tools() -> None:
    adapter = _anthropic_adapter()
    params = ChatParams(
        messages=[ChatMessage(role="user", content="oi")],
        max_tokens=None,
        temperature=None,
        top_p=None,
        stop=None,
        tools=[_TOOL_DEF],
        tool_choice="none",
    )
    kwargs = adapter._request_kwargs("claude-sonnet-4-5", params)
    assert "tools" not in kwargs
    assert "tool_choice" not in kwargs


async def test_anthropic_response_maps_tool_use() -> None:
    adapter = _anthropic_adapter()
    fake_response = SimpleNamespace(
        content=[
            SimpleNamespace(type="text", text="deixa eu calcular"),
            SimpleNamespace(type="tool_use", id="toolu_1", name="calc", input={"x": 4}),
        ],
        usage=SimpleNamespace(input_tokens=9, output_tokens=4),
        stop_reason="tool_use",
    )
    adapter._client = SimpleNamespace(
        messages=SimpleNamespace(create=AsyncMock(return_value=fake_response))
    )
    result = await adapter.complete("claude-sonnet-4-5", TOOL_PARAMS)
    assert result.finish_reason == "tool_calls"  # tool_use -> tool_calls
    assert result.text == "deixa eu calcular"
    assert result.tool_calls is not None
    [tc] = result.tool_calls
    assert tc.id == "toolu_1"
    assert tc.function.name == "calc"
    # input dict -> string JSON (formato uniforme)
    assert tc.function.arguments == '{"x": 4}'
