"""Adapter Runrun.it (F1-T6): credencial por tenant, backoff em 429 (mock) e
cache reduzindo chamadas repetidas — mesmo padrao do adapter Meta."""

import json

import fakeredis.aioredis
import httpx
import pytest

from ai.mcp_servers import runrunit
from ai.mcp_servers.credentials import CredentialStore
from ai.mcp_servers.dispatch import ToolExecutionError

pytestmark = pytest.mark.anyio

TENANT = "tenant-1"
CREDENTIAL = {"app_key": "app-key-1", "user_token": "user-token-1"}


async def _no_sleep(_delay: float) -> None:
    pass


async def _store_with_credential() -> CredentialStore:
    store = CredentialStore(fakeredis.aioredis.FakeRedis(decode_responses=True))
    await store.save(TENANT, "runrunit", CREDENTIAL)
    return store


def _tools(handler, redis_client=None, credentials=None):
    http = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    redis_client = redis_client or fakeredis.aioredis.FakeRedis(decode_responses=True)
    tools = runrunit.build_tools(
        http=http, redis_client=redis_client, credentials=credentials, backoff_sleep=_no_sleep
    )
    return {t.name: t for t in tools}


async def test_tool_without_credential_is_a_clear_error() -> None:
    store = CredentialStore(fakeredis.aioredis.FakeRedis(decode_responses=True))
    tools = _tools(lambda r: httpx.Response(200, json={}), credentials=store)
    with pytest.raises(ToolExecutionError, match="credencial do Runrun.it"):
        await tools["list_tasks"].handler(TENANT, {})


async def test_list_tasks_sends_app_key_and_user_token() -> None:
    store = await _store_with_credential()
    captured: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        captured.append(request)
        return httpx.Response(200, json=[{"id": "t1", "title": "Tarefa 1"}])

    tools = _tools(handler, credentials=store)
    result = await tools["list_tasks"].handler(TENANT, {"state": "open"})
    assert json.loads(result) == [{"id": "t1", "title": "Tarefa 1"}]
    assert captured[0].headers["app-key"] == "app-key-1"
    assert captured[0].headers["user-token"] == "user-token-1"
    assert captured[0].url.params["state"] == "open"


async def test_get_task_requires_task_id() -> None:
    tools = _tools(
        lambda r: httpx.Response(200, json={}),
        credentials=CredentialStore(fakeredis.aioredis.FakeRedis(decode_responses=True)),
    )
    with pytest.raises(ToolExecutionError, match="task_id"):
        await tools["get_task"].handler(TENANT, {})


async def test_backoff_retries_on_429_then_succeeds() -> None:
    store = await _store_with_credential()
    calls = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        if calls < 2:
            return httpx.Response(429)
        return httpx.Response(200, json={"id": "t1"})

    tools = _tools(handler, credentials=store)
    result = await tools["get_task"].handler(TENANT, {"task_id": "t1"})
    assert json.loads(result) == {"id": "t1"}
    assert calls == 2


async def test_cache_hit_avoids_second_upstream_call() -> None:
    store = await _store_with_credential()
    redis_client = fakeredis.aioredis.FakeRedis(decode_responses=True)
    calls = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        return httpx.Response(200, json=[{"n": calls}])

    tools = _tools(handler, redis_client=redis_client, credentials=store)
    first = await tools["list_tasks"].handler(TENANT, {})
    second = await tools["list_tasks"].handler(TENANT, {})

    assert first == second
    assert calls == 1
