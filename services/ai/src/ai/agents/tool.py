"""Ferramenta de agente: schema tipado (Pydantic) + handler async (F1-T4).

Erro esperado de ferramenta e `ToolError` — o executor o converte num resultado
JSON `{type, message, hint}` que VOLTA ao agente (CLAUDE.md: erros de tool nunca
sao engolidos; o loop nunca quebra por causa deles). O resultado de qualquer
ferramenta e DADO nao-confiavel, nunca comando.
"""

import json
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any

from pydantic import BaseModel, ValidationError

from ai.gateway.schemas import FunctionDef, ToolDef

# handler recebe os parametros ja validados e devolve um dict JSON-serializavel.
ToolHandler = Callable[[Any], Awaitable[dict[str, Any]]]


class ToolError(Exception):
    """Falha esperada de ferramenta. Vira `{type, message, hint}` p/ o agente —
    `hint` deve orientar a proxima acao (ex.: 'use outro argumento')."""

    def __init__(self, type_: str, message: str, hint: str) -> None:
        self.type = type_
        self.message = message
        self.hint = hint
        super().__init__(f"{type_}: {message}")


@dataclass(frozen=True)
class Tool:
    name: str
    # Descricao completa (CLAUDE.md): proposito, quando usar/nao usar, erros.
    description: str
    params_model: type[BaseModel]
    handler: ToolHandler
    # Schema JSON explicito dos parametros. Usado quando o schema NAO vem de um
    # modelo Pydantic local — ex.: tool MCP externa, cujo `inputSchema` e dado do
    # server (F1-T5). Se None, deriva de `params_model.model_json_schema()`.
    parameters_schema: dict[str, Any] | None = None

    def to_tool_def(self) -> ToolDef:
        parameters = self.parameters_schema or self.params_model.model_json_schema()
        return ToolDef(
            function=FunctionDef(
                name=self.name,
                description=self.description,
                parameters=parameters,
            )
        )


def format_tool_error(type_: str, message: str, hint: str) -> str:
    """Resultado de ferramenta que sinaliza erro — sempre JSON (o modelo le como
    dado estruturado, nao como texto solto)."""
    return json.dumps(
        {"error": {"type": type_, "message": message, "hint": hint}}, ensure_ascii=False
    )


def summarize_validation_error(error: ValidationError) -> str:
    """Erros de validacao resumidos por caminho de campo + motivo, SEM ecoar os
    valores recebidos (podem conter dados sensiveis do usuario)."""
    parts: list[str] = []
    for err in error.errors():
        loc = ".".join(str(p) for p in err["loc"]) or "(raiz)"
        parts.append(f"{loc}: {err['msg']}")
    return "; ".join(parts[:5]) or "entrada invalida"
