"""Registro de agentes (F1-T4). Em codigo por enquanto (dict); o servico e
stateless, entao o registro e reconstruido no boot. Preparado p/ descoberta
A2A via GET /v1/agents."""

from collections.abc import Iterable

from ai.agents.definition import AgentDefinition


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


def default_registry() -> AgentRegistry:
    # import tardio evita ciclo (builtin importa definition/tool).
    from ai.agents.builtin.calculator import calculator_agent

    return AgentRegistry([calculator_agent()])
