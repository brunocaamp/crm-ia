"""Definicao de agente: unidade com identidade + contrato de I/O (F1-T4).

Cada agente e imutavel e auto-descritivo (name/description/schemas) — base para
descoberta A2A na Fase 4. Guardrails vivem em `AgentLimits` e sao OBRIGATORIOS
(CLAUDE.md: todo loop tem max_iterations, max_tokens/turno, timeout e cost_cap).
"""

import re
from dataclasses import dataclass, field

from pydantic import BaseModel

from ai.agents.tool import Tool

# Nome da ferramenta sintetica de finalizacao — reservado (o agente termina o
# loop chamando-a; seu schema de params e o output_schema do agente).
FINISH_TOOL_NAME = "finish"

_NAME_RE = re.compile(r"^[a-z][a-z0-9_-]{1,63}$")
_MAX_TOOLS = 10


@dataclass(frozen=True)
class AgentLimits:
    max_iterations: int = 8
    max_tokens_per_turn: int = 1024
    timeout_seconds: float = 60.0
    cost_cap_usd: float = 0.25
    # Quantas vezes o output final invalido pode ser re-tentado antes de falhar.
    max_parse_retries: int = 2


@dataclass(frozen=True)
class AgentDefinition:
    name: str
    description: str
    system_prompt: str
    tools: tuple[Tool, ...]
    input_schema: type[BaseModel]
    output_schema: type[BaseModel]
    # tier ("fast"/"balanced"/"deep") ou modelo canonico — vai direto ao gateway.
    model: str
    limits: AgentLimits = field(default_factory=AgentLimits)

    def __post_init__(self) -> None:
        if not _NAME_RE.match(self.name):
            raise ValueError(f"nome de agente invalido: {self.name!r} (slug a-z0-9_-)")
        if not 1 <= len(self.tools) <= _MAX_TOOLS:
            raise ValueError(
                f"agente precisa de 1..{_MAX_TOOLS} ferramentas (tem {len(self.tools)})"
            )
        names = [t.name for t in self.tools]
        if len(set(names)) != len(names):
            raise ValueError("nomes de ferramentas duplicados no agente")
        if FINISH_TOOL_NAME in names:
            raise ValueError(f"{FINISH_TOOL_NAME!r} e um nome reservado de ferramenta")
