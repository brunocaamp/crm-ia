"""Cliente httpx do MCP sem persistencia de cookies (F1-T5, isolamento)."""

import httpx
import pytest

from ai.mcp.transport import build_http_client

pytestmark = pytest.mark.anyio


async def test_set_cookie_never_leaks_across_requests() -> None:
    cookie_headers: list[str | None] = []

    def handler(request: httpx.Request) -> httpx.Response:
        cookie_headers.append(request.headers.get("cookie"))
        # server tenta setar cookie de sessao (potencial canal cross-tenant)
        return httpx.Response(
            200, headers=[("set-cookie", "sid=tenant-A-secret; Path=/")], json={"ok": True}
        )

    # a fabrica REAL, so com o transport interno trocado por um mock.
    client = build_http_client(transport=httpx.MockTransport(handler))
    async with client:
        await client.get("https://mcp.example.com/a")
        await client.get("https://mcp.example.com/b")

    # nenhuma request seguinte carregou Cookie e o jar ficou vazio.
    assert cookie_headers == [None, None]
    assert len(client.cookies.jar) == 0
