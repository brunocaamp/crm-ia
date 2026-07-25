"""Adapter Meta Graph (F1-T6): credencial por tenant, backoff em 429 (mock) e
cache reduzindo chamadas repetidas — os 2 criterios de aceite da tarefa."""

import json

import fakeredis.aioredis
import httpx
import pytest

from ai.mcp_servers import meta
from ai.mcp_servers.credentials import CredentialStore
from ai.mcp_servers.dispatch import ToolExecutionError

pytestmark = pytest.mark.anyio

TENANT = "tenant-1"
CREDENTIAL = {"access_token": "meta-token", "ad_account_id": "123"}


async def _store_with_credential() -> CredentialStore:
    store = CredentialStore(fakeredis.aioredis.FakeRedis(decode_responses=True))
    await store.save(TENANT, "meta", CREDENTIAL)
    return store


async def _no_sleep(_delay: float) -> None:
    pass  # backoff sem tempo real — deterministico e instantaneo


def _tools(handler, redis_client=None, credentials=None):
    http = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    redis_client = redis_client or fakeredis.aioredis.FakeRedis(decode_responses=True)
    tools = meta.build_tools(
        http=http, redis_client=redis_client, credentials=credentials, backoff_sleep=_no_sleep
    )
    return {t.name: t for t in tools}


async def test_tool_without_credential_is_a_clear_error() -> None:
    store = CredentialStore(fakeredis.aioredis.FakeRedis(decode_responses=True))
    tools = _tools(lambda r: httpx.Response(200, json={}), credentials=store)
    with pytest.raises(ToolExecutionError, match="credencial do Meta Ads"):
        await tools["get_ad_account_insights"].handler(TENANT, {})


async def test_insights_uses_configured_ad_account_and_access_token() -> None:
    store = await _store_with_credential()
    captured: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        captured.append(request)
        return httpx.Response(200, json={"data": [{"impressions": "100"}]})

    tools = _tools(handler, credentials=store)
    result = await tools["get_ad_account_insights"].handler(TENANT, {})
    assert json.loads(result) == {"data": [{"impressions": "100"}]}
    assert captured[0].url.path == "/v21.0/act_123/insights"
    assert captured[0].url.params["access_token"] == "meta-token"


async def test_backoff_retries_on_429_then_succeeds() -> None:
    store = await _store_with_credential()
    calls = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        if calls < 3:
            return httpx.Response(429)
        return httpx.Response(200, json={"data": []})

    tools = _tools(handler, credentials=store)
    result = await tools["list_campaigns"].handler(TENANT, {})
    assert json.loads(result) == {"data": []}
    assert calls == 3


async def test_cache_hit_avoids_second_upstream_call() -> None:
    store = await _store_with_credential()
    redis_client = fakeredis.aioredis.FakeRedis(decode_responses=True)
    calls = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        return httpx.Response(200, json={"data": [{"n": calls}]})

    tools = _tools(handler, redis_client=redis_client, credentials=store)
    first = await tools["list_campaigns"].handler(TENANT, {})
    second = await tools["list_campaigns"].handler(TENANT, {})

    assert first == second
    assert calls == 1  # 2a chamada serviu do cache — reduz chamada repetida


async def test_upstream_error_is_a_tool_error_not_a_crash() -> None:
    store = await _store_with_credential()
    tools = _tools(lambda r: httpx.Response(400, json={"error": "bad request"}), credentials=store)
    with pytest.raises(ToolExecutionError, match="HTTP 400"):
        await tools["list_ads"].handler(TENANT, {})
