"""Registro de agentes (F1-T4). Em codigo por enquanto (dict); o servico e
stateless, entao o registro e reconstruido no boot. Preparado p/ descoberta
A2A via GET /v1/agents."""

from collections.abc import Iterable
from typing import TYPE_CHECKING

from ai.agents.definition import AgentDefinition

if TYPE_CHECKING:
    from ai.config import Settings


class AgentRegistry:
    def __init__(self, agents: Iterable[AgentDefinition]) -> None:
        self._agents: dict[str, AgentDefinition] = {}
        for agent in agents:
            if agent.name in self._agents:
                raise ValueError(f"agente duplicado no registro: {agent.name}")
            self._agents[agent.name] = agent

    def get(self, name: str) -> AgentDefinition | None:
        return self._agents.get(name)

    def list(self) -> list[AgentDefinition]:
        return list(self._agents.values())


def default_registry(settings: "Settings | None" = None) -> AgentRegistry:
    # import tardio evita ciclo (builtin importa definition/tool).
    from ai.agents.builtin.automation_parser import automation_parser_agent
    from ai.agents.builtin.calculator import calculator_agent
    from ai.agents.builtin.explain_metric import explain_metric_agent

    explain_kwargs: dict = {}
    parser_kwargs: dict = {}
    if settings is not None:
        explain_kwargs = {
            "model": settings.explain_metric_model,
            "cost_cap_usd": settings.explain_metric_cost_cap_usd,
            # 0 na env = cache desligado (o AgentDefinition exige TTL positivo).
            "cache_ttl_seconds": settings.explain_metric_cache_ttl_seconds or None,
        }
        parser_kwargs = {
            "model": settings.automation_parser_model,
            "cost_cap_usd": settings.automation_parser_cost_cap_usd,
        }
    return AgentRegistry(
        [
            calculator_agent(),
            explain_metric_agent(**explain_kwargs),
            automation_parser_agent(**parser_kwargs),
        ]
    )
