"""Validacao dos schemas de function calling (F1-T4)."""

import pytest
from pydantic import ValidationError

from ai.gateway.schemas import ChatMessage, FunctionCall, ToolCall

_TOOL_CALL = ToolCall(id="call_1", function=FunctionCall(name="calc", arguments="{}"))


def test_assistant_with_tool_calls_may_omit_content() -> None:
    msg = ChatMessage(role="assistant", tool_calls=[_TOOL_CALL])
    assert msg.content is None
    assert msg.tool_calls is not None


def test_tool_role_requires_tool_call_id() -> None:
    with pytest.raises(ValidationError):
        ChatMessage(role="tool", content="42")


def test_tool_role_requires_content() -> None:
    with pytest.raises(ValidationError):
        ChatMessage(role="tool", tool_call_id="call_1")


def test_tool_role_valid() -> None:
    msg = ChatMessage(role="tool", tool_call_id="call_1", content="42")
    assert msg.role == "tool"


def test_tool_calls_only_on_assistant() -> None:
    with pytest.raises(ValidationError):
        ChatMessage(role="user", content="oi", tool_calls=[_TOOL_CALL])


def test_user_without_content_rejected() -> None:
    with pytest.raises(ValidationError):
        ChatMessage(role="user")


def test_plain_messages_still_valid() -> None:
    # Compat F1-T1: {role, content} continua valido sem nada de tools.
    assert ChatMessage(role="user", content="oi").tool_calls is None
