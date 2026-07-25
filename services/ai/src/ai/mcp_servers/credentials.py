"""Credencial por tenant dos providers externos (Meta/Runrun.it) — F1-T6.

DIFERENTE do `TokenStore` do MCP Host (F1-T5, `ai/mcp/tokens.py`): aquele
guarda um token OAuth de um server MCP de terceiro genuino. Aqui a credencial
e obtida FORA de qualquer dance OAuth (token de longa duracao do Meta System
User, App-Key/User-Token do Runrun.it) — o tenant só cola o valor num
endpoint de configuracao (`router.py`). Redis, chave `ext:cred:{tenant}:
{provider}`, JSON livre por provider (o formato e decidido por quem consome —
`meta.py`/`runrunit.py`).
"""

import json

import redis.asyncio as redis


def _key(tenant_id: str, provider: str) -> str:
    if not tenant_id:
        raise ValueError("tenant_id vazio: credencial externa exige tenant (isolamento)")
    if not provider:
        raise ValueError("provider vazio: credencial externa exige provider")
    return f"ext:cred:{tenant_id}:{provider}"


class CredentialStore:
    def __init__(self, client: redis.Redis) -> None:
        self._redis = client

    async def save(self, tenant_id: str, provider: str, credential: dict[str, str]) -> None:
        await self._redis.set(_key(tenant_id, provider), json.dumps(credential))

    async def get(self, tenant_id: str, provider: str) -> dict[str, str] | None:
        raw = await self._redis.get(_key(tenant_id, provider))
        if raw is None:
            return None
        return json.loads(raw)

    async def delete(self, tenant_id: str, provider: str) -> None:
        await self._redis.delete(_key(tenant_id, provider))
