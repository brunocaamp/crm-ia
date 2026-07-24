"""Isolamento multi-tenant do MCP Host (F1-T5) — TESTE OBRIGATORIO.

Prova que tenant A nunca usa credencial/escopo de B: tokens em chaves separadas,
cada chamada MCP carrega o bearer do seu proprio tenant, o token so e gravado sob
o tenant que iniciou o fluxo, e state desconhecido no callback e rejeitado (CSRF).
"""

import time
from urllib.parse import parse_qs, urlparse

import pytest

from ai.mcp.errors import McpNotAuthorizedError, McpOAuthError
from ai.mcp.oauth import OAuthToken
from tests.mcp.fakes import (
    SERVER_ID,
    TENANT_A,
    TENANT_B,
    FakeBackend,
    make_host,
)

pytestmark = pytest.mark.anyio


def _valid(access: str) -> OAuthToken:
    return OAuthToken(access, "Bearer", "rt", time.time() + 3600, "read")


def _state_from(url: str) -> str:
    return parse_qs(urlparse(url).query)["state"][0]


async def test_tenant_b_never_reads_tenant_a_token() -> None:
    host, store, _ = make_host(FakeBackend())
    await store.save_token(TENANT_A, SERVER_ID, _valid("token-de-A"))

    # B nao autorizou: falha FECHADA (nunca cai no token de A).
    with pytest.raises(McpNotAuthorizedError):
        await host.get_valid_token(tenant_id=TENANT_B, server_id=SERVER_ID)
    # A continua funcionando com o proprio token.
    assert await host.get_valid_token(tenant_id=TENANT_A, server_id=SERVER_ID) == "token-de-A"


async def test_each_tenant_uses_its_own_bearer() -> None:
    backend = FakeBackend()
    host, store, _ = make_host(backend)
    await store.save_token(TENANT_A, SERVER_ID, _valid("bearer-A"))
    await store.save_token(TENANT_B, SERVER_ID, _valid("bearer-B"))

    await host.list_tools(tenant_id=TENANT_A, server_id=SERVER_ID)
    await host.list_tools(tenant_id=TENANT_B, server_id=SERVER_ID)

    bearers = {b for b in backend.mcp_bearers if b}
    assert "Bearer bearer-A" in bearers
    assert "Bearer bearer-B" in bearers  # cada tenant com seu proprio token


async def test_callback_rejects_unknown_state() -> None:
    host, _, _ = make_host(FakeBackend())
    with pytest.raises(McpOAuthError):  # anti-CSRF/replay
        await host.complete_authorization(state="state-forjado", code="c")


async def test_flow_binds_token_to_originating_tenant() -> None:
    host, store, _ = make_host(FakeBackend())
    url = await host.begin_authorization(tenant_id=TENANT_A, server_id=SERVER_ID)
    tenant, server = await host.complete_authorization(state=_state_from(url), code="code-1")

    assert tenant == TENANT_A and server == SERVER_ID
    # token gravado SO sob A — jamais aparece sob B.
    assert await store.get_token(TENANT_A, SERVER_ID) is not None
    assert await store.get_token(TENANT_B, SERVER_ID) is None
