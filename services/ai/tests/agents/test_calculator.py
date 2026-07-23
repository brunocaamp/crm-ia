"""Agente calculator (F1-T4): AST seguro + e2e pelo executor."""

import pytest

from ai.agents.builtin.calculator import (
    CalculateParams,
    NowParams,
    _calculate,
    _now,
    calculator_agent,
)
from ai.agents.tool import ToolError
from tests.agents.fakes import TENANT, finish_result, make_executor, tool_call_result

pytestmark = pytest.mark.anyio


async def test_calculate_basic_arithmetic() -> None:
    result = await _calculate(CalculateParams(expression="2 * (3 + 4)"))
    assert result["result"] == 14


async def test_calculate_rejects_names_and_calls() -> None:
    for expr in ["__import__('os')", "x + 1", "abs(-3)", "open('f')"]:
        with pytest.raises(ToolError) as exc:
            await _calculate(CalculateParams(expression=expr))
        assert exc.value.type in {"unsupported_expression", "invalid_syntax"}


async def test_calculate_division_by_zero() -> None:
    with pytest.raises(ToolError) as exc:
        await _calculate(CalculateParams(expression="1 / 0"))
    assert exc.value.type == "division_by_zero"


async def test_calculate_blocks_huge_power() -> None:
    with pytest.raises(ToolError) as exc:
        await _calculate(CalculateParams(expression="10 ** 10 ** 10"))
    assert exc.value.type == "unsupported_expression"


async def test_now_returns_utc() -> None:
    result = await _now(NowParams())
    assert result["timezone"] == "UTC"
    assert "T" in result["iso"]


async def test_calculator_agent_e2e() -> None:
    # o modelo (fake) chama calculate e depois finish com a resposta.
    executor, _, _ = make_executor(
        [
            tool_call_result("calculate", {"expression": "12 * 12"}),
            finish_result({"answer": "144", "reasoning": "12 vezes 12 sao 144"}),
        ]
    )
    from ai.agents.builtin.calculator import CalculatorInput

    response = await executor.run(
        calculator_agent(), CalculatorInput(question="quanto e 12 x 12?"), tenant_id=TENANT
    )
    assert response.status == "completed"
    assert response.output == {"answer": "144", "reasoning": "12 vezes 12 sao 144"}
