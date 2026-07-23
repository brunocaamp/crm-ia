"""Contrato HTTP dos agentes (F1-T4)."""

from typing import Any, Literal

from pydantic import BaseModel, ConfigDict

RunStatus = Literal["completed", "failed"]
# Por que o run parou quando status="failed" (guardrail que disparou ou erro
# de gateway ja sanitizado).
StopReason = Literal[
    "max_iterations",
    "timeout",
    "cost_cap",
    "parse_retries_exhausted",
    "gateway_error",
]


class AgentUsage(BaseModel):
    iterations: int
    prompt_tokens: int
    completion_tokens: int
    cost_usd: float


class AgentRunRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")

    # Validado contra o input_schema do agente no router (nao aqui — depende
    # de qual agente).
    input: dict[str, Any]


class AgentRunResponse(BaseModel):
    run_id: str
    agent: str
    status: RunStatus
    output: dict[str, Any] | None = None
    error: str | None = None
    reason: StopReason | None = None
    usage: AgentUsage


class AgentInfo(BaseModel):
    """Identidade + contrato de I/O de um agente (descoberta A2A)."""

    name: str
    description: str
    model: str
    input_schema: dict[str, Any]
    output_schema: dict[str, Any]
    tools: list[dict[str, str]]
    limits: dict[str, float | int]
