"""Cache de resultado de run de agente (F2-T11).

Uma explicacao custa uma cadeia de chamadas de LLM; repetir a MESMA pergunta
minutos depois nao deveria custar de novo. Opt-in por agente
(`AgentDefinition.cache_ttl_seconds`) — default e sem cache.

Duas regras que fazem o cache ser honesto:

1. 🔒 A chave carrega o tenant. Esta e a segunda estrutura do projeto que vive
   FORA do RLS (a primeira foi o cache de painel da F2-T8), entao o isolamento
   nao e uma policy do Postgres — e o formato da chave, e tem teste dedicado.
2. So `status="completed"` entra. Um run que estourou o cost cap ou o timeout
   nao pode ficar servido pelo TTL inteiro: seria transformar uma falha
   transitoria em resposta oficial.

A "assinatura" do agente (prompt + schema de saida + modelo) entra no hash:
mexer no prompt invalida o cache sozinho, sem ninguem lembrar de bumpar versao.
"""

import hashlib
import json
import logging
from typing import Any

import redis.asyncio as redis

from ai.agents.definition import AgentDefinition
from ai.agents.schemas import AgentRunResponse

logger = logging.getLogger(__name__)


def agent_signature(agent: AgentDefinition) -> str:
    """Hash do que muda a RESPOSTA para o mesmo input: prompt, contrato de saida
    e modelo. (Os limites nao entram: alterar o cost cap nao muda o conteudo de
    uma explicacao que ja coube nele.)"""
    payload = json.dumps(
        {
            "prompt": agent.system_prompt,
            "output": agent.output_schema.model_json_schema(),
            "model": agent.model,
            "mcp": list(agent.mcp_servers),
        },
        sort_keys=True,
        ensure_ascii=False,
    )
    return hashlib.sha256(payload.encode()).hexdigest()[:16]


def run_cache_key(*, tenant_id: str, agent: AgentDefinition, input_data: dict[str, Any]) -> str:
    digest = hashlib.sha256(
        json.dumps(
            {"signature": agent_signature(agent), "input": input_data},
            sort_keys=True,
            ensure_ascii=False,
        ).encode()
    ).hexdigest()
    return f"ai:agent:cache:{tenant_id}:{agent.name}:{digest}"


class AgentRunCache:
    def __init__(self, redis_client: redis.Redis) -> None:
        self._redis = redis_client

    async def get(self, key: str) -> AgentRunResponse | None:
        try:
            raw = await self._redis.get(key)
        except Exception:
            # Cache indisponivel nunca derruba um run — so custa uma re-execucao.
            logger.exception("falha ao ler cache de run (ignorada)")
            return None
        if raw is None:
            return None
        try:
            return AgentRunResponse.model_validate_json(raw)
        except ValueError:
            logger.warning("entrada de cache de run invalida — ignorada")
            return None

    async def set(self, key: str, response: AgentRunResponse, ttl_seconds: int) -> None:
        if response.status != "completed":
            return
        try:
            await self._redis.set(key, response.model_dump_json(), ex=ttl_seconds)
        except Exception:
            logger.exception("falha ao gravar cache de run (ignorada)")
