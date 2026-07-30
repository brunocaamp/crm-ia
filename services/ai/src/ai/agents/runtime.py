"""Runtime de um run de agente: tools de MCP por tenant + escopo + cache (F2-T11).

O executor (F1-T4) so sabe rodar o loop com as tools que recebe. Falta a camada
que decide QUAIS tools existem neste run e sob QUAL escopo elas rodam — e e aqui
que ela mora, fora do executor e fora do agente:

- **tools por tenant**: um agente declara `mcp_servers` e as tools sao resolvidas
  no inicio do run via `McpHost.tools_for_agent` (F1-T5), no mesmo caminho de
  producao do endpoint humano. Server MCP fora do ar vira run `failed` com
  motivo, nunca 500.
- 🔴 **escopo herdado**: se o input e um `ScopedAgentInput`, o escopo do pedido
  (projeto, fonte, conta) e FORCADO em toda chamada de ferramenta e sumido do
  schema que o modelo ve. O modelo investiga dentro do recorte da pergunta; ele
  nao escolhe o recorte. A janela de tempo, ao contrario, e so um DEFAULT —
  alargar o periodo para achar contexto e investigacao legitima.
- **cache do run**: opt-in por agente (`ai/agents/cache.py`).
"""

import logging
from copy import deepcopy
from dataclasses import replace
from typing import Any, Protocol
from uuid import uuid4

import redis.asyncio as redis
from pydantic import BaseModel

from ai.agents.cache import AgentRunCache, run_cache_key
from ai.agents.definition import AgentDefinition
from ai.agents.executor import AgentExecutor
from ai.agents.schemas import AgentRunResponse, AgentUsage, StopReason
from ai.agents.tool import Tool

logger = logging.getLogger(__name__)


class McpToolProvider(Protocol):
    """O pedaco do `McpHost` (F1-T5) de que este modulo depende — Protocol em vez
    de import direto: o host importa `agents.tool`, e o runtime nao precisa
    conhecer nada de OAuth/catalogo para pedir as tools de um tenant."""

    async def tools_for_agent(self, *, tenant_id: str, server_id: str) -> tuple[Tool, ...]: ...


class ScopedAgentInput(BaseModel):
    """Input que carrega o escopo do pedido para dentro das ferramentas.

    `forced_*` vence o modelo; `default_*` so preenche o que ele omitiu;
    `merged_*` combina chave a chave (o modelo consegue trocar uma chave sem
    perder o resto do contexto)."""

    def forced_tool_args(self) -> dict[str, Any]:
        return {}

    def default_tool_args(self) -> dict[str, Any]:
        return {}

    def merged_tool_args(self) -> dict[str, dict[str, Any]]:
        return {}

    def scope_project_id(self) -> str | None:
        return None


def _prune_schema(schema: dict[str, Any] | None, hidden: set[str]) -> dict[str, Any] | None:
    """Tira do schema exposto ao modelo os campos que ele nao controla. Deixar o
    campo visivel e so ignorar o valor seria convidar o modelo a tentar (e a
    explicar ao usuario um recorte que nao aconteceu)."""
    if not schema or not hidden:
        return schema
    pruned = deepcopy(schema)
    properties = pruned.get("properties")
    if isinstance(properties, dict):
        pruned["properties"] = {k: v for k, v in properties.items() if k not in hidden}
    required = pruned.get("required")
    if isinstance(required, list):
        pruned["required"] = [r for r in required if r not in hidden]
    return pruned


def bind_tools(tools: tuple[Tool, ...], input_data: BaseModel) -> tuple[Tool, ...]:
    """Ancora as tools no escopo do input. Input que nao e `ScopedAgentInput`
    passa reto (o agente recebe as tools como vieram)."""
    if not isinstance(input_data, ScopedAgentInput):
        return tools
    forced = {k: v for k, v in input_data.forced_tool_args().items() if v is not None}
    defaults = {k: v for k, v in input_data.default_tool_args().items() if v is not None}
    merged = {k: v for k, v in input_data.merged_tool_args().items() if v}
    if not (forced or defaults or merged):
        return tools
    return tuple(_bind_tool(tool, forced, defaults, merged) for tool in tools)


def _bind_tool(
    tool: Tool,
    forced: dict[str, Any],
    defaults: dict[str, Any],
    merged: dict[str, dict[str, Any]],
) -> Tool:
    original = tool.handler
    params_model = tool.params_model

    async def handler(params: BaseModel) -> dict[str, Any]:
        supplied = {k: v for k, v in params.model_dump().items() if v is not None}
        args: dict[str, Any] = {**defaults, **supplied, **forced}
        for key, base in merged.items():
            from_model = supplied.get(key)
            # Merge por chave: o contexto do pedido sobrevive, mas o modelo
            # consegue trocar uma dimensao (ex.: level=account -> level=campaign,
            # sem o que a quebra por campanha voltaria vazia).
            args[key] = {**base, **from_model} if isinstance(from_model, dict) else dict(base)
        return await original(params_model.model_validate(args))

    return replace(
        tool,
        handler=handler,
        parameters_schema=_prune_schema(tool.parameters_schema, set(forced)),
    )


async def resolve_runtime_tools(
    agent: AgentDefinition, *, tenant_id: str, mcp_host: McpToolProvider | None
) -> tuple[Tool, ...]:
    """Tools MCP do agente, resolvidas para ESTE tenant. Levanta se o host nao
    estiver disponivel — quem chama converte em run `failed`."""
    if not agent.mcp_servers:
        return ()
    if mcp_host is None:
        raise RuntimeError("MCP host indisponivel para um agente que depende de tools MCP")
    resolved: tuple[Tool, ...] = ()
    for server_id in agent.mcp_servers:
        resolved += await mcp_host.tools_for_agent(tenant_id=tenant_id, server_id=server_id)
    return resolved


def failed_run(agent: AgentDefinition, *, reason: StopReason, error: str) -> AgentRunResponse:
    return AgentRunResponse(
        run_id=f"run-{uuid4().hex}",
        agent=agent.name,
        status="failed",
        reason=reason,
        error=error,
        usage=AgentUsage(iterations=0, prompt_tokens=0, completion_tokens=0, cost_usd=0.0),
    )


async def run_agent(
    *,
    executor: AgentExecutor,
    agent: AgentDefinition,
    input_data: BaseModel,
    tenant_id: str,
    project_id: str | None = None,
    mcp_host: McpToolProvider | None = None,
    redis_client: redis.Redis | None = None,
) -> AgentRunResponse:
    """Executa um agente com tools de runtime, escopo herdado e cache."""
    cache: AgentRunCache | None = None
    key = ""
    if agent.cache_ttl_seconds and redis_client is not None:
        cache = AgentRunCache(redis_client)
        key = run_cache_key(
            tenant_id=tenant_id, agent=agent, input_data=input_data.model_dump(mode="json")
        )
        hit = await cache.get(key)
        if hit is not None:
            return hit.model_copy(update={"cached": True})

    try:
        extra_tools = await resolve_runtime_tools(agent, tenant_id=tenant_id, mcp_host=mcp_host)
    except Exception as error:  # noqa: BLE001 — server MCP fora do ar nao e 500
        logger.exception("falha ao resolver tools MCP do agente '%s'", agent.name)
        return failed_run(
            agent,
            reason="tools_unavailable",
            error=f"ferramentas indisponiveis: {type(error).__name__}",
        )

    scoped_project = project_id
    if isinstance(input_data, ScopedAgentInput):
        scoped_project = project_id or input_data.scope_project_id()

    response = await executor.run(
        agent,
        input_data,
        tenant_id=tenant_id,
        project_id=scoped_project,
        extra_tools=bind_tools(extra_tools, input_data),
    )
    if cache is not None:
        await cache.set(key, response, agent.cache_ttl_seconds or 0)
    return response
