"""Backoff/rate-limit compartilhado pelos adapters Meta Graph e Runrun.it (F1-T6).

429/5xx -> backoff exponencial + jitter, honrando `Retry-After` (segundos)
quando o provider manda. Tambem extrai os headers de uso do Meta
(`X-App-Usage`/`X-Ad-Account-Usage`/`X-Business-Use-Case-Usage`, JSON) so para
observabilidade (log) — nunca bloqueia a chamada por conta deles.
"""

import asyncio
import json
import logging
import random
from collections.abc import Awaitable, Callable

import httpx

logger = logging.getLogger(__name__)

_RETRYABLE_STATUS = {429, 500, 502, 503, 504}
_USAGE_HEADERS = ("x-app-usage", "x-ad-account-usage", "x-business-use-case-usage")


def parse_usage_headers(headers: httpx.Headers) -> dict[str, dict]:
    """Extrai os headers de uso do Meta Graph API (JSON por header). Headers
    ausentes/invalidos sao ignorados — isto e so telemetria, nunca critico."""
    usage: dict[str, dict] = {}
    for name in _USAGE_HEADERS:
        raw = headers.get(name)
        if not raw:
            continue
        try:
            usage[name] = json.loads(raw)
        except ValueError:
            continue
    return usage


def _retry_delay(
    response: httpx.Response, attempt: int, base_delay: float, max_delay: float
) -> float:
    retry_after = response.headers.get("retry-after")
    if retry_after:
        try:
            return min(max_delay, float(retry_after))
        except ValueError:
            pass  # header nao-numerico (data HTTP) — cai no backoff exponencial
    exponential = min(max_delay, base_delay * (2**attempt))
    return exponential + random.uniform(0, base_delay)


async def request_with_backoff(
    request_fn: Callable[[], Awaitable[httpx.Response]],
    *,
    max_retries: int = 3,
    base_delay: float = 0.5,
    max_delay: float = 8.0,
    sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
) -> httpx.Response:
    """Executa `request_fn` (uma chamada httpx completa) com retry em 429/5xx.

    `request_fn` e chamado de novo a cada tentativa (sem estado compartilhado
    entre elas). Loga os headers de uso do Meta a cada resposta, sucesso ou
    nao — visibilidade sem bloquear a chamada."""
    attempt = 0
    while True:
        response = await request_fn()
        usage = parse_usage_headers(response.headers)
        if usage:
            logger.info("uso reportado pelo provider", extra={"usage": usage})
        if response.status_code not in _RETRYABLE_STATUS or attempt >= max_retries:
            return response
        delay = _retry_delay(response, attempt, base_delay, max_delay)
        logger.warning(
            "resposta %s do provider — tentativa %d/%d em %.2fs",
            response.status_code,
            attempt + 1,
            max_retries,
            delay,
        )
        await sleep(delay)
        attempt += 1
