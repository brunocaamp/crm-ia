"""Token store Redis (F1-T5): chaves por tenant, TTL do fluxo, round-trip."""

import pytest

from ai.mcp.oauth import OAuthToken
from ai.mcp.tokens import FlowState, _token_key
from tests.mcp.fakes import SERVER_ID, TENANT_A, TENANT_B, make_store

pytestmark = pytest.mark.anyio


def _token(access: str = "at") -> OAuthToken:
    return OAuthToken(
        access_token=access, token_type="Bearer", refresh_token="rt", expires_at=None, scope="read"
    )


def test_token_key_requires_tenant_and_server() -> None:
    with pytest.raises(ValueError):
        _token_key("", SERVER_ID)
    with pytest.raises(ValueError):
        _token_key(TENANT_A, "")


def test_token_key_isolates_by_tenant() -> None:
    assert _token_key(TENANT_A, SERVER_ID) == f"mcp:token:{TENANT_A}:{SERVER_ID}"
    assert _token_key(TENANT_A, SERVER_ID) != _token_key(TENANT_B, SERVER_ID)


async def test_token_roundtrip_and_delete() -> None:
    store, _ = make_store()
    await store.save_token(TENANT_A, SERVER_ID, _token("secret-access"))
    got = await store.get_token(TENANT_A, SERVER_ID)
    assert got is not None and got.access_token == "secret-access"
    await store.delete_token(TENANT_A, SERVER_ID)
    assert await store.get_token(TENANT_A, SERVER_ID) is None


async def test_token_has_guard_ttl() -> None:
    store, redis_client = make_store()
    await store.save_token(TENANT_A, SERVER_ID, _token("at"))
    # token nao fica indefinidamente no Redis (refresh renova o TTL).
    ttl = await redis_client.ttl(f"mcp:token:{TENANT_A}:{SERVER_ID}")
    assert ttl > 0


async def test_flow_roundtrip_and_ttl() -> None:
    store, redis_client = make_store()
    await store.save_flow("st", FlowState(TENANT_A, SERVER_ID, "verifier", "https://cb"))
    got = await store.get_flow("st")
    assert got is not None
    assert got.tenant_id == TENANT_A
    assert got.code_verifier == "verifier"
    ttl = await redis_client.ttl("mcp:oauth:flow:st")
    assert 0 < ttl <= 600  # TTL curto do fluxo
    await store.delete_flow("st")
    assert await store.get_flow("st") is None
