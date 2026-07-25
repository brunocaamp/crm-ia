"""Cache Redis de resposta de API externa (F1-T6): cache hit reduz chamadas."""

import fakeredis.aioredis
import pytest

from ai.mcp_servers.cache import cache_key, cached_json

pytestmark = pytest.mark.anyio


def test_cache_key_isolates_by_tenant_and_params() -> None:
    k1 = cache_key("meta", "tenant-a", "insights", {"date_preset": "last_7d"})
    k2 = cache_key("meta", "tenant-b", "insights", {"date_preset": "last_7d"})
    k3 = cache_key("meta", "tenant-a", "insights", {"date_preset": "last_30d"})
    assert k1 != k2  # tenant diferente
    assert k1 != k3  # params diferentes
    assert k1 == cache_key("meta", "tenant-a", "insights", {"date_preset": "last_7d"})


async def test_cache_hit_avoids_second_fetch() -> None:
    redis_client = fakeredis.aioredis.FakeRedis(decode_responses=True)
    calls = 0

    async def fetch() -> dict:
        nonlocal calls
        calls += 1
        return {"value": 42}

    key = cache_key("meta", "tenant-a", "insights", {})
    first = await cached_json(redis_client, key, 300, fetch)
    second = await cached_json(redis_client, key, 300, fetch)

    assert first == {"value": 42}
    assert second == {"value": 42}
    assert calls == 1  # a 2a chamada veio do cache — reduz chamada repetida


async def test_different_keys_do_not_share_cache() -> None:
    redis_client = fakeredis.aioredis.FakeRedis(decode_responses=True)
    calls = 0

    async def fetch() -> dict:
        nonlocal calls
        calls += 1
        return {"n": calls}

    key_a = cache_key("meta", "tenant-a", "insights", {})
    key_b = cache_key("meta", "tenant-b", "insights", {})
    result_a = await cached_json(redis_client, key_a, 300, fetch)
    result_b = await cached_json(redis_client, key_b, 300, fetch)

    assert result_a == {"n": 1}
    assert result_b == {"n": 2}
    assert calls == 2
