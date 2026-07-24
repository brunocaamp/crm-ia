"""Store Redis do MCP Host (F1-T5): tokens OAuth + estado transiente do fluxo.

FRONTEIRA MULTI-TENANT DURA: a chave do token SEMPRE inclui `tenant_id`
(`_token_key` recusa tenant vazio). Nao existe caminho que leia o token de A a
partir do contexto de B — o isolamento e o formato da chave, nao um WHERE
opcional. O estado do fluxo (`mcp:oauth:flow:{state}`) carrega o tenant que o
originou; o token so e gravado sob esse tenant no callback.
"""

import json
from dataclasses import asdict, dataclass

import redis.asyncio as redis

from ai.mcp.oauth import OAuthToken

# TTL curto do estado do fluxo: o humano tem ~10min pra concluir o consentimento.
_FLOW_TTL_SECONDS = 600
# TTL de guarda do token: refresh renova (reseta o TTL); tokens abandonados nao
# ficam indefinidamente no Redis. 90 dias cobre a vida tipica de um refresh token.
_TOKEN_TTL_SECONDS = 60 * 60 * 24 * 90


@dataclass(frozen=True)
class FlowState:
    tenant_id: str
    server_id: str
    code_verifier: str
    redirect_uri: str

    def __repr__(self) -> str:  # code_verifier e segredo do PKCE — nunca vazar
        return (
            f"FlowState(tenant_id={self.tenant_id!r}, server_id={self.server_id!r}, "
            f"code_verifier='***', redirect_uri={self.redirect_uri!r})"
        )


def _flow_key(state: str) -> str:
    if not state:
        raise ValueError("state vazio: chave de fluxo OAuth exige state")
    return f"mcp:oauth:flow:{state}"


def _token_key(tenant_id: str, server_id: str) -> str:
    # Isolamento por tenant: sem tenant_id NAO ha chave. Falha fechada.
    if not tenant_id:
        raise ValueError("tenant_id vazio: token MCP exige tenant (isolamento multi-tenant)")
    if not server_id:
        raise ValueError("server_id vazio: token MCP exige server")
    return f"mcp:token:{tenant_id}:{server_id}"


class TokenStore:
    def __init__(self, client: redis.Redis) -> None:
        self._redis = client

    # --------------------------------------------------------------- flow
    async def save_flow(self, state: str, flow: FlowState) -> None:
        await self._redis.set(_flow_key(state), json.dumps(asdict(flow)), ex=_FLOW_TTL_SECONDS)

    async def get_flow(self, state: str) -> FlowState | None:
        raw = await self._redis.get(_flow_key(state))
        if raw is None:
            return None
        return FlowState(**json.loads(raw))

    async def delete_flow(self, state: str) -> None:
        await self._redis.delete(_flow_key(state))

    # -------------------------------------------------------------- token
    async def save_token(self, tenant_id: str, server_id: str, token: OAuthToken) -> None:
        await self._redis.set(
            _token_key(tenant_id, server_id), json.dumps(asdict(token)), ex=_TOKEN_TTL_SECONDS
        )

    async def get_token(self, tenant_id: str, server_id: str) -> OAuthToken | None:
        raw = await self._redis.get(_token_key(tenant_id, server_id))
        if raw is None:
            return None
        return OAuthToken(**json.loads(raw))

    async def delete_token(self, tenant_id: str, server_id: str) -> None:
        await self._redis.delete(_token_key(tenant_id, server_id))
