import json

import fakeredis.aioredis
import pytest

from ai.gateway.costs import CostTracker, current_month
from ai.gateway.pricing import cost_micro_usd
from tests.gateway.fakes import TENANT, make_settings

pytestmark = pytest.mark.anyio

PROJECT = "proj-1"
SESSION = "sessao-1"


@pytest.fixture
def redis_client() -> fakeredis.aioredis.FakeRedis:
    return fakeredis.aioredis.FakeRedis(decode_responses=True)


async def _charge_once(tracker: CostTracker, *, prompt: int = 1000, completion: int = 500) -> int:
    cost = cost_micro_usd("gpt-4o-mini", prompt, completion)
    await tracker.charge(
        tenant_id=TENANT,
        project_id=PROJECT,
        session_id=SESSION,
        model="gpt-4o-mini",
        provider="openai",
        prompt_tokens=prompt,
        completion_tokens=completion,
        cost_micro=cost,
        usage_estimated=False,
    )
    return cost


async def test_charge_increments_tenant_project_and_session(redis_client) -> None:
    tracker = CostTracker(redis_client, make_settings())
    cost = await _charge_once(tracker)
    cost += await _charge_once(tracker)

    month = current_month()
    for key in (
        f"ai:usage:{TENANT}:{month}",
        f"ai:usage:{TENANT}:project:{PROJECT}:{month}",
        f"ai:usage:session:{SESSION}",
    ):
        data = await redis_client.hgetall(key)
        assert int(data["prompt_tokens"]) == 2000, key
        assert int(data["completion_tokens"]) == 1000, key
        assert int(data["cost_micro_usd"]) == cost, key
        assert int(data["requests"]) == 2, key

    # sessao tem TTL (janela renovada); contadores mensais nao
    assert await redis_client.ttl(f"ai:usage:session:{SESSION}") > 0
    assert await redis_client.ttl(f"ai:usage:{TENANT}:{month}") == -1


async def test_get_usage_returns_totals(redis_client) -> None:
    tracker = CostTracker(redis_client, make_settings())
    cost = await _charge_once(tracker)

    usage = await tracker.get_usage(TENANT, project_id=PROJECT, session_id=SESSION)
    assert usage["tenantId"] == TENANT
    assert usage["tenant"]["prompt_tokens"] == 1000
    assert usage["tenant"]["requests"] == 1
    assert usage["tenant"]["cost_usd"] == pytest.approx(cost / 1_000_000)
    assert usage["project"]["completion_tokens"] == 500
    assert usage["session"]["completion_tokens"] == 500


async def test_charge_publishes_usage_event_with_shared_envelope(redis_client) -> None:
    tracker = CostTracker(redis_client, make_settings())
    cost = await _charge_once(tracker)

    entries = await redis_client.xrange("events:ai.usage")
    assert len(entries) == 1
    [(_, fields)] = entries
    envelope = json.loads(fields["envelope"])
    # mesmo shape de packages/shared (EventEnvelope)
    assert set(envelope) == {"eventId", "tenantId", "type", "payload", "occurredAt"}
    assert envelope["tenantId"] == TENANT
    assert envelope["type"] == "ai.usage.recorded"
    payload = envelope["payload"]
    assert payload["model"] == "gpt-4o-mini"
    assert payload["provider"] == "openai"
    assert payload["promptTokens"] == 1000
    assert payload["completionTokens"] == 500
    assert payload["costUsd"] == pytest.approx(cost / 1_000_000)
    assert payload["projectId"] == PROJECT
    assert payload["sessionId"] == SESSION
