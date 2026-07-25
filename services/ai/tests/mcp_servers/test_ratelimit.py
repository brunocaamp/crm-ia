"""Backoff/rate-limit (F1-T6): retry em 429/5xx, Retry-After, headers de uso."""

import httpx
import pytest

from ai.mcp_servers.ratelimit import parse_usage_headers, request_with_backoff

pytestmark = pytest.mark.anyio


async def _fake_sleep(_delay: float) -> None:
    pass  # nao dorme de verdade — testes ficam instantaneos


def test_parse_usage_headers_extracts_known_headers() -> None:
    headers = httpx.Headers(
        {
            "X-App-Usage": '{"call_count": 10}',
            "X-Ad-Account-Usage": '{"acc_id_util_pct": 25}',
            "X-Unrelated": "ignored",
        }
    )
    usage = parse_usage_headers(headers)
    assert usage["x-app-usage"] == {"call_count": 10}
    assert usage["x-ad-account-usage"] == {"acc_id_util_pct": 25}
    assert "x-unrelated" not in usage


def test_parse_usage_headers_ignores_invalid_json() -> None:
    headers = httpx.Headers({"X-App-Usage": "not-json"})
    assert parse_usage_headers(headers) == {}


async def test_backoff_retries_on_429_then_succeeds() -> None:
    responses = [httpx.Response(429), httpx.Response(429), httpx.Response(200, json={"ok": True})]
    calls = 0

    async def request_fn() -> httpx.Response:
        nonlocal calls
        response = responses[calls]
        calls += 1
        return response

    response = await request_with_backoff(request_fn, max_retries=3, sleep=_fake_sleep)
    assert response.status_code == 200
    assert calls == 3  # 2 tentativas falhas + 1 sucesso


async def test_backoff_gives_up_after_max_retries() -> None:
    calls = 0

    async def request_fn() -> httpx.Response:
        nonlocal calls
        calls += 1
        return httpx.Response(429)

    response = await request_with_backoff(request_fn, max_retries=2, sleep=_fake_sleep)
    assert response.status_code == 429
    assert calls == 3  # tentativa inicial + 2 retries


async def test_backoff_honors_retry_after_header() -> None:
    delays: list[float] = []

    async def sleep_spy(delay: float) -> None:
        delays.append(delay)

    calls = 0

    async def request_fn() -> httpx.Response:
        nonlocal calls
        calls += 1
        if calls == 1:
            return httpx.Response(429, headers={"Retry-After": "2"})
        return httpx.Response(200, json={"ok": True})

    response = await request_with_backoff(request_fn, max_retries=3, sleep=sleep_spy)
    assert response.status_code == 200
    assert delays == [2.0]


async def test_non_retryable_status_returns_immediately() -> None:
    calls = 0

    async def request_fn() -> httpx.Response:
        nonlocal calls
        calls += 1
        return httpx.Response(404)

    response = await request_with_backoff(request_fn, max_retries=3, sleep=_fake_sleep)
    assert response.status_code == 404
    assert calls == 1  # 404 nao e retryable — nao insiste
