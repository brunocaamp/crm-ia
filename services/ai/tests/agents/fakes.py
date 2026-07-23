"""Fakes/helpers dos testes de agentes (F1-T4).

Reusa o FakeAdapter scriptavel do gateway: cada item do script e uma resposta
do LLM (com ou sem tool_calls) que o executor consome em sequencia. O adapter
e registrado sob TODOS os provedores, entao o `model` do agente (tier/canonico)
sempre resolve para ele.
"""

import asyncio
import json

import fakeredis.aioredis
from fastapi.testclient import TestClient
from pydantic import BaseModel, Field

from ai.agents.definition import FINISH_TOOL_NAME, AgentDefinition, AgentLimits
from ai.agents.executor import AgentExecutor
from ai.agents.registry import AgentRegistry
from ai.agents.tool import Tool, ToolError
from ai.config import PROVIDER_NAMES, Settings
from ai.gateway.adapters.base import CompletionResult, ProviderError
from ai.gateway.breaker import CircuitBreaker
from ai.gateway.costs import CostTracker
from ai.gateway.schemas import FunctionCall, ToolCall
from ai.gateway.service import GatewayService
from ai.main import create_app
from tests.gateway.fakes import TENANT, FakeAdapter, make_settings

__all__ = [
    "TENANT",
    "SampleInput",
    "SampleOutput",
    "make_test_agent",
    "make_executor",
    "make_agent_client",
    "tool_call_result",
    "finish_result",
    "slow_tool",
]


def tool_call_result(
    name: str,
    arguments: dict,
    *,
    call_id: str = "call_1",
    prompt_tokens: int = 100,
    completion_tokens: int = 50,
) -> CompletionResult:
    """Uma resposta do LLM que pede UMA tool call (finish_reason tool_calls)."""
    return CompletionResult(
        text="",
        finish_reason="tool_calls",
        prompt_tokens=prompt_tokens,
        completion_tokens=completion_tokens,
        tool_calls=(
            ToolCall(
                id=call_id,
                function=FunctionCall(name=name, arguments=json.dumps(arguments)),
            ),
        ),
    )


def finish_result(output: dict, **kwargs) -> CompletionResult:
    """Resposta que chama a ferramenta finish com o output final."""
    return tool_call_result(FINISH_TOOL_NAME, output, **kwargs)


# -------------------------------------------------------------- agente de teste


class SampleInput(BaseModel):
    query: str = Field(description="a pergunta")


class SampleOutput(BaseModel):
    result: str = Field(description="a resposta")


class _EchoParams(BaseModel):
    value: str


class _NoParams(BaseModel):
    pass


async def _echo(params: _EchoParams) -> dict:
    return {"echo": params.value}


async def _failing(params: _NoParams) -> dict:
    raise ToolError("boom", "falha proposital da ferramenta", "nao chame esta de novo")


async def _slow(params: _NoParams) -> dict:
    await asyncio.sleep(5.0)  # cortado pelo timeout do agente muito antes disto
    return {"done": True}


def echo_tool() -> Tool:
    return Tool(
        name="echo", description="ecoa o valor recebido", params_model=_EchoParams, handler=_echo
    )


def failing_tool() -> Tool:
    return Tool(
        name="failing", description="sempre falha", params_model=_NoParams, handler=_failing
    )


def slow_tool() -> Tool:
    return Tool(name="slow", description="demora demais", params_model=_NoParams, handler=_slow)


def make_test_agent(
    *,
    tools: tuple[Tool, ...] | None = None,
    limits: AgentLimits | None = None,
) -> AgentDefinition:
    return AgentDefinition(
        name="tester",
        description="agente usado nos testes",
        system_prompt="voce e um agente de teste",
        tools=tools or (echo_tool(), failing_tool()),
        input_schema=SampleInput,
        output_schema=SampleOutput,
        # balanced => 1o candidato e anthropic (o FakeAdapter registrado).
        model="balanced",
        limits=limits or AgentLimits(),
    )


# ------------------------------------------------------------------- montadores


def _build_gateway(
    script: list[CompletionResult | ProviderError],
    settings: Settings,
    redis_client: fakeredis.aioredis.FakeRedis,
) -> tuple[GatewayService, FakeAdapter]:
    adapter = FakeAdapter("anthropic", script=script)
    # mesmo adapter sob todos os provedores: qualquer rota cai nele.
    adapters = {name: adapter for name in PROVIDER_NAMES}
    costs = CostTracker(redis_client, settings)
    gateway = GatewayService(adapters, CircuitBreaker(redis_client), costs, settings)
    return gateway, adapter


def make_executor(
    script: list[CompletionResult | ProviderError],
    *,
    settings: Settings | None = None,
) -> tuple[AgentExecutor, FakeAdapter, fakeredis.aioredis.FakeRedis]:
    settings = settings or make_settings()
    redis_client = fakeredis.aioredis.FakeRedis(decode_responses=True)
    gateway, adapter = _build_gateway(script, settings, redis_client)
    return AgentExecutor(gateway), adapter, redis_client


def make_agent_client(
    script: list[CompletionResult | ProviderError],
    *,
    agent: AgentDefinition | None = None,
    settings: Settings | None = None,
) -> tuple[TestClient, FakeAdapter, fakeredis.aioredis.FakeRedis]:
    agent = agent or make_test_agent()
    settings = settings or make_settings()
    redis_client = fakeredis.aioredis.FakeRedis(decode_responses=True)
    gateway, adapter = _build_gateway(script, settings, redis_client)
    app = create_app(
        settings=settings,
        redis_client=redis_client,
        gateway=gateway,
        agent_registry=AgentRegistry([agent]),
    )
    return TestClient(app), adapter, redis_client
