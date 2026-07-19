"""Circuit breaker por provedor, com estado no Redis.

Estado fora do processo (regra: servico stateless) — coerente entre replicas.
N falhas dentro da janela → abre por `cooldown` segundos (chave com TTL; o
half-open e o proprio expirar da chave: a proxima tentativa e o probe, e
sucesso zera o contador de falhas).
"""

from dataclasses import dataclass

import redis.asyncio as redis


def _failures_key(provider: str) -> str:
    return f"ai:cb:{provider}:failures"


def _open_key(provider: str) -> str:
    return f"ai:cb:{provider}:open"


@dataclass(frozen=True)
class BreakerConfig:
    failure_threshold: int = 5
    window_seconds: int = 60
    cooldown_seconds: int = 30


class CircuitBreaker:
    def __init__(self, client: redis.Redis, config: BreakerConfig | None = None) -> None:
        self._redis = client
        self._config = config or BreakerConfig()

    async def is_open(self, provider: str) -> bool:
        return bool(await self._redis.exists(_open_key(provider)))

    async def record_failure(self, provider: str) -> None:
        key = _failures_key(provider)
        count = await self._redis.incr(key)
        if count == 1:
            await self._redis.expire(key, self._config.window_seconds)
        if count >= self._config.failure_threshold:
            await self._redis.set(_open_key(provider), "1", ex=self._config.cooldown_seconds)
            await self._redis.delete(key)

    async def record_success(self, provider: str) -> None:
        await self._redis.delete(_failures_key(provider))
