import fakeredis.aioredis
import pytest

from ai.gateway.breaker import BreakerConfig, CircuitBreaker

pytestmark = pytest.mark.anyio


@pytest.fixture
def redis_client() -> fakeredis.aioredis.FakeRedis:
    return fakeredis.aioredis.FakeRedis(decode_responses=True)


async def test_stays_closed_below_threshold(redis_client) -> None:
    breaker = CircuitBreaker(redis_client, BreakerConfig(failure_threshold=3))
    await breaker.record_failure("openai")
    await breaker.record_failure("openai")
    assert await breaker.is_open("openai") is False


async def test_opens_at_threshold(redis_client) -> None:
    breaker = CircuitBreaker(redis_client, BreakerConfig(failure_threshold=3))
    for _ in range(3):
        await breaker.record_failure("openai")
    assert await breaker.is_open("openai") is True
    # abrir e por provedor: gemini continua fechado
    assert await breaker.is_open("gemini") is False


async def test_success_resets_failure_window(redis_client) -> None:
    breaker = CircuitBreaker(redis_client, BreakerConfig(failure_threshold=3))
    await breaker.record_failure("openai")
    await breaker.record_failure("openai")
    await breaker.record_success("openai")
    await breaker.record_failure("openai")
    await breaker.record_failure("openai")
    assert await breaker.is_open("openai") is False


async def test_half_open_after_cooldown_expiry(redis_client) -> None:
    breaker = CircuitBreaker(redis_client, BreakerConfig(failure_threshold=1, cooldown_seconds=60))
    await breaker.record_failure("glm")
    assert await breaker.is_open("glm") is True
    # simula expirar do cooldown (half-open = chave open some)
    await redis_client.delete("ai:cb:glm:open")
    assert await breaker.is_open("glm") is False
