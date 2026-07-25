"""Cache Redis de respostas de API externa (Meta/Runrun.it) — F1-T6.

Reduz chamada repetida dentro do TTL. Chave por provider+tenant+endpoint+
params (hash) — nao mistura tenants nem parametros diferentes na mesma
entrada (nunca serve o cache de um tenant para outro).
"""

import hashlib
import json
from collections.abc import Awaitable, Callable
from typing import Any

import redis.asyncio as redis


def cache_key(provider: str, tenant_id: str, endpoint: str, params: dict[str, Any]) -> str:
    digest = hashlib.sha256(
        json.dumps({"endpoint": endpoint, "params": params}, sort_keys=True).encode()
    ).hexdigest()
    return f"ai:cache:{provider}:{tenant_id}:{digest}"


async def cached_json(
    redis_client: redis.Redis,
    key: str,
    ttl_seconds: int,
    fetch: Callable[[], Awaitable[Any]],
) -> Any:
    cached = await redis_client.get(key)
    if cached is not None:
        return json.loads(cached)
    value = await fetch()
    await redis_client.set(key, json.dumps(value), ex=ttl_seconds)
    return value
