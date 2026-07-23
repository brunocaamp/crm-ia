"""Tool → ToolDef, formatacao de erro e resumo de validacao (F1-T4)."""

import json

from pydantic import BaseModel, Field, ValidationError

from ai.agents.tool import Tool, format_tool_error, summarize_validation_error


class _Params(BaseModel):
    n: int = Field(description="um numero")


async def _handler(params: _Params) -> dict:
    return {"n": params.n}


def test_to_tool_def_carries_json_schema() -> None:
    tool = Tool(name="calc", description="soma", params_model=_Params, handler=_handler)
    tool_def = tool.to_tool_def()
    assert tool_def.type == "function"
    assert tool_def.function.name == "calc"
    assert tool_def.function.description == "soma"
    assert tool_def.function.parameters["properties"]["n"]["type"] == "integer"


def test_format_tool_error_is_structured_json() -> None:
    raw = format_tool_error("boom", "deu ruim", "tente de novo")
    parsed = json.loads(raw)
    assert parsed["error"] == {"type": "boom", "message": "deu ruim", "hint": "tente de novo"}


def test_summarize_validation_error_omits_values() -> None:
    try:
        _Params.model_validate({"n": "nao-e-numero"})
    except ValidationError as error:
        summary = summarize_validation_error(error)
    # cita o campo e o motivo, mas NUNCA o valor recebido
    assert "n:" in summary
    assert "nao-e-numero" not in summary
