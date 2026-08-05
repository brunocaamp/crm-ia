"""Validacao de AgentDefinition (F1-T4): identidade + limites de tools."""

import pytest
from pydantic import BaseModel

from ai.agents.definition import AgentDefinition, AgentLimits
from ai.agents.tool import Tool


class _P(BaseModel):
    pass


async def _noop(params: _P) -> dict:
    return {}


def _tool(name: str) -> Tool:
    return Tool(name=name, description="x", params_model=_P, handler=_noop)


class _IO(BaseModel):
    x: str


def _agent(**kwargs) -> AgentDefinition:
    base = {
        "name": "agente",
        "description": "d",
        "system_prompt": "s",
        "tools": (_tool("a"),),
        "input_schema": _IO,
        "output_schema": _IO,
        "model": "fast",
    }
    base.update(kwargs)
    return AgentDefinition(**base)  # type: ignore[arg-type]


def test_valid_agent_has_defaults() -> None:
    agent = _agent()
    assert agent.limits == AgentLimits()


def test_zero_tools_rejected() -> None:
    with pytest.raises(ValueError, match="1..10"):
        _agent(tools=())


def test_structured_only_allows_zero_tools() -> None:
    # Agente de saida estruturada pura (F3-T4): 0 tools estaticas e valido.
    agent = _agent(tools=(), structured_only=True)
    assert agent.tools == ()
    assert agent.structured_only is True


def test_more_than_ten_tools_rejected() -> None:
    with pytest.raises(ValueError, match="1..10"):
        _agent(tools=tuple(_tool(f"t{i}") for i in range(11)))


def test_duplicate_tool_names_rejected() -> None:
    with pytest.raises(ValueError, match="duplicad"):
        _agent(tools=(_tool("a"), _tool("a")))


def test_finish_is_reserved() -> None:
    with pytest.raises(ValueError, match="reservado"):
        _agent(tools=(_tool("finish"),))


def test_invalid_name_rejected() -> None:
    with pytest.raises(ValueError, match="nome de agente"):
        _agent(name="Nome Invalido")
