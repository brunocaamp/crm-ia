"""Fabrica do cliente httpx do MCP Host (F1-T5).

ISOLAMENTO MULTI-TENANT: o app compartilha UM `httpx.AsyncClient` entre todos os
tenants/servers. httpx persiste `Set-Cookie` num cookie jar no nivel do client e
reenvia em requests seguintes ao mesmo host — se um server MCP setasse cookie de
sessao durante o fluxo do tenant A, a proxima chamada do tenant B ao mesmo host
carregaria o cookie de A (canal cross-tenant). O protocolo e header-based (Bearer
+ Mcp-Session-Id), entao NUNCA queremos cookies.

Subclasse de `httpx.Cookies` nao resolve: o AsyncClient re-embrulha qualquer jar
recebido num `Cookies` puro, descartando overrides. Interceptamos no TRANSPORTE
(ponto de extensao publico): removemos `Set-Cookie` antes do httpx extrair, entao
o jar compartilhado nunca acumula nada — sem perder o pool de conexoes.
"""

import httpx


class _CookieStrippingTransport(httpx.AsyncBaseTransport):
    """Remove `Set-Cookie` da resposta antes do httpx guardar no jar."""

    def __init__(self, inner: httpx.AsyncBaseTransport) -> None:
        self._inner = inner

    async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
        response = await self._inner.handle_async_request(request)
        if "set-cookie" in response.headers:
            del response.headers["set-cookie"]  # remove TODAS as ocorrencias
        return response

    async def aclose(self) -> None:
        await self._inner.aclose()


def build_http_client(
    *,
    timeout: float = 30.0,
    transport: httpx.AsyncBaseTransport | None = None,
    mounts: dict[str, httpx.AsyncBaseTransport] | None = None,
) -> httpx.AsyncClient:
    """Cliente httpx que NUNCA persiste cookies. `transport` injetavel p/ testes.

    `mounts` (F1-T6): roteia prefixos de URL especificos para outro transporte
    — usado para montar os servers MCP de 1a parte via `httpx.ASGITransport`
    (loopback em memoria, nunca sai por um socket real) enquanto o resto do
    trafego (servers MCP de terceiro genuinos) continua indo pela rede."""
    inner = transport or httpx.AsyncHTTPTransport()
    return httpx.AsyncClient(
        timeout=timeout, transport=_CookieStrippingTransport(inner), mounts=mounts
    )
