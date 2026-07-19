"""Client Redis assincrono (caps, breaker, contadores, eventos de uso).

Funcao separada para injecao em testes (fakeredis.aioredis.FakeRedis expoe a
mesma interface). decode_responses=True: tudo str, sem bytes vazando.
"""

import redis.asyncio as redis


def build_redis(url: str) -> redis.Redis:
    return redis.from_url(url, decode_responses=True)
