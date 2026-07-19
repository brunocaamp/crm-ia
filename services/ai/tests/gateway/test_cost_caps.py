import fakeredis.aioredis
import pytest

from ai.config import MICRO_USD
from ai.gateway.costs import CostCapExceededError, CostTracker, current_month
from tests.gateway.fakes import TENANT, make_settings

pytestmark = pytest.mark.anyio


@pytest.fixture
def redis_client() -> fakeredis.aioredis.FakeRedis:
    return fakeredis.aioredis.FakeRedis(decode_responses=True)


async def _preload_tenant_cost(redis_client, tenant: str, micro: int) -> None:
    await redis_client.hset(f"ai:usage:{tenant}:{current_month()}", "cost_micro_usd", micro)


async def test_passes_under_caps(redis_client) -> None:
    tracker = CostTracker(redis_client, make_settings(session_cap_usd=1.0, tenant_cap_usd=25.0))
    await _preload_tenant_cost(redis_client, TENANT, 10 * MICRO_USD)
    await tracker.check_caps(TENANT, "sessao-1")  # nao levanta


async def test_tenant_cap_blocks(redis_client) -> None:
    tracker = CostTracker(redis_client, make_settings(tenant_cap_usd=25.0))
    await _preload_tenant_cost(redis_client, TENANT, 25 * MICRO_USD)
    with pytest.raises(CostCapExceededError) as excinfo:
        await tracker.check_caps(TENANT, None)
    assert excinfo.value.scope == "tenant"
    assert excinfo.value.cap_micro_usd == 25 * MICRO_USD


async def test_session_cap_blocks(redis_client) -> None:
    tracker = CostTracker(redis_client, make_settings(session_cap_usd=1.0))
    await redis_client.hset("ai:usage:session:sessao-x", "cost_micro_usd", 1 * MICRO_USD)
    with pytest.raises(CostCapExceededError) as excinfo:
        await tracker.check_caps(TENANT, "sessao-x")
    assert excinfo.value.scope == "session"


async def test_no_session_id_skips_session_cap(redis_client) -> None:
    tracker = CostTracker(redis_client, make_settings(session_cap_usd=0.0))
    # session cap zerado bloquearia qualquer sessao — mas sem session_id nao ha
    # cap de sessao a checar; so o de tenant (folgado) se aplica.
    await tracker.check_caps(TENANT, None)


async def test_tenant_cap_override_via_redis(redis_client) -> None:
    tracker = CostTracker(redis_client, make_settings(tenant_cap_usd=25.0))
    # override por tenant: cap de $2 para ESTE tenant
    await redis_client.set(f"ai:cap:tenant:{TENANT}", 2 * MICRO_USD)
    await _preload_tenant_cost(redis_client, TENANT, 3 * MICRO_USD)
    with pytest.raises(CostCapExceededError) as excinfo:
        await tracker.check_caps(TENANT, None)
    assert excinfo.value.cap_micro_usd == 2 * MICRO_USD

    # outro tenant segue no default ($25) e passa com os mesmos $3 usados
    other = "22222222-2222-4222-8222-222222222222"
    await _preload_tenant_cost(redis_client, other, 3 * MICRO_USD)
    await tracker.check_caps(other, None)


async def test_error_message_is_clear(redis_client) -> None:
    tracker = CostTracker(redis_client, make_settings(tenant_cap_usd=25.0))
    await _preload_tenant_cost(redis_client, TENANT, 26 * MICRO_USD)
    with pytest.raises(CostCapExceededError) as excinfo:
        await tracker.check_caps(TENANT, None)
    message = str(excinfo.value)
    assert "cost cap" in message
    assert "26" in message  # usado
    assert "25" in message  # cap
