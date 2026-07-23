"""Agente de exemplo `calculator` (F1-T4) — auto-contido, sem rede.

Duas ferramentas: `calculate` (avaliador aritmetico seguro por AST — sem eval,
sem nomes/funcoes) e `get_current_datetime`. Serve aos criterios de aceite
(resolve tarefa simples com 1-2 ferramentas) sem depender de servico externo.
"""

import ast
import operator
from datetime import UTC, datetime
from typing import Any

from pydantic import BaseModel, Field

from ai.agents.definition import AgentDefinition
from ai.agents.tool import Tool, ToolError

_MAX_EXPR_LEN = 200
# Teto do expoente: barra DoS tipo 10**10**10 (o expoente interno estoura isto).
_MAX_POW_EXP = 64

_BINOPS: dict[type, Any] = {
    ast.Add: operator.add,
    ast.Sub: operator.sub,
    ast.Mult: operator.mul,
    ast.Div: operator.truediv,
    ast.Mod: operator.mod,
    ast.Pow: operator.pow,
    ast.FloorDiv: operator.floordiv,
}
_UNARYOPS: dict[type, Any] = {ast.UAdd: operator.pos, ast.USub: operator.neg}


def _eval(node: ast.AST) -> float:
    if isinstance(node, ast.Expression):
        return _eval(node.body)
    if isinstance(node, ast.Constant):
        # bool e subclasse de int — rejeita p/ nao aceitar True/False como numero.
        if isinstance(node.value, bool) or not isinstance(node.value, int | float):
            raise ToolError(
                "unsupported_expression",
                "apenas numeros sao permitidos como valores",
                "use numeros e operadores aritmeticos",
            )
        return node.value
    if isinstance(node, ast.BinOp) and type(node.op) in _BINOPS:
        left, right = _eval(node.left), _eval(node.right)
        if isinstance(node.op, ast.Pow) and abs(right) > _MAX_POW_EXP:
            raise ToolError(
                "unsupported_expression",
                f"expoente acima do limite ({_MAX_POW_EXP})",
                "use expoentes menores",
            )
        try:
            return _BINOPS[type(node.op)](left, right)
        except ZeroDivisionError:
            raise ToolError("division_by_zero", "divisao por zero", "verifique o divisor") from None
        except (OverflowError, ValueError) as error:
            raise ToolError(
                "math_error", f"erro aritmetico: {type(error).__name__}", "use numeros menores"
            ) from None
    if isinstance(node, ast.UnaryOp) and type(node.op) in _UNARYOPS:
        return _UNARYOPS[type(node.op)](_eval(node.operand))
    # Name (variaveis), Call (funcoes), Attribute etc. caem aqui — nunca avaliados.
    raise ToolError(
        "unsupported_expression",
        "expressao contem elemento nao suportado",
        "use apenas numeros e os operadores + - * / % ** //",
    )


class CalculatorInput(BaseModel):
    question: str = Field(description="pergunta em linguagem natural, ex.: 'quanto e 12% de 250?'")


class CalculatorOutput(BaseModel):
    answer: str = Field(description="a resposta final para o usuario")
    reasoning: str = Field(description="raciocinio resumido de como chegou na resposta")


class CalculateParams(BaseModel):
    expression: str = Field(description="expressao aritmetica pura, ex.: '2 * (3 + 4)'")


class NowParams(BaseModel):
    pass


async def _calculate(params: CalculateParams) -> dict[str, Any]:
    expression = params.expression
    if len(expression) > _MAX_EXPR_LEN:
        raise ToolError(
            "expression_too_long",
            f"expressao acima de {_MAX_EXPR_LEN} caracteres",
            "envie uma expressao menor",
        )
    try:
        tree = ast.parse(expression, mode="eval")
    except SyntaxError:
        raise ToolError(
            "invalid_syntax", "expressao com sintaxe invalida", "revise a expressao"
        ) from None
    return {"result": _eval(tree)}


async def _now(params: NowParams) -> dict[str, Any]:
    return {"iso": datetime.now(UTC).isoformat(), "timezone": "UTC"}


def calculator_agent() -> AgentDefinition:
    return AgentDefinition(
        name="calculator",
        description="Resolve perguntas de aritmetica passo a passo usando ferramentas.",
        system_prompt=(
            "Voce e um assistente que resolve perguntas de matematica. Use a ferramenta "
            "'calculate' para toda conta (nunca calcule de cabeca) e 'get_current_datetime' "
            "quando a pergunta depender da data ou hora atual. Ao final, chame 'finish' com "
            "a resposta e um raciocinio curto."
        ),
        tools=(
            Tool(
                name="calculate",
                description=(
                    "Avalia uma expressao aritmetica (+, -, *, /, %, ** e //) e retorna o "
                    "resultado numerico. Use para QUALQUER conta. NAO aceita variaveis, "
                    "funcoes ou texto — apenas numeros e operadores. Erros possiveis: "
                    "division_by_zero, unsupported_expression, invalid_syntax."
                ),
                params_model=CalculateParams,
                handler=_calculate,
            ),
            Tool(
                name="get_current_datetime",
                description=(
                    "Retorna a data e a hora atuais em UTC (ISO 8601). Use quando a pergunta "
                    "depender de 'agora'/'hoje'. Nao recebe parametros."
                ),
                params_model=NowParams,
                handler=_now,
            ),
        ),
        input_schema=CalculatorInput,
        output_schema=CalculatorOutput,
        model="fast",
    )
