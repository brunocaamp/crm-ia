"""CredentialStore (F1-T6): credencial por tenant dos providers externos.

DIFERENTE do TokenStore de OAuth (F1-T5) — chave/valor livres, sem dance
OAuth. Isolamento por tenant e a MESMA fronteira dura: chave sempre inclui
tenant_id, recusa vazio."""

import fakeredis.aioredis
import pytest

from ai.mcp_servers.credentials import CredentialStore, _key

pytestmark = pytest.mark.anyio


def _store() -> CredentialStore:
    return CredentialStore(fakeredis.aioredis.FakeRedis(decode_responses=True))


def test_key_requires_tenant_and_provider() -> None:
    with pytest.raises(ValueError):
        _key("", "meta")
    with pytest.raises(ValueError):
        _key("tenant-1", "")


def test_key_isolates_by_tenant_and_provider() -> None:
    assert _key("tenant-a", "meta") == "ext:cred:tenant-a:meta"
    assert _key("tenant-a", "meta") != _key("tenant-b", "meta")
    assert _key("tenant-a", "meta") != _key("tenant-a", "runrunit")


async def test_roundtrip_and_delete() -> None:
    store = _store()
    await store.save("tenant-a", "meta", {"access_token": "tok", "ad_account_id": "123"})
    got = await store.get("tenant-a", "meta")
    assert got == {"access_token": "tok", "ad_account_id": "123"}
    await store.delete("tenant-a", "meta")
    assert await store.get("tenant-a", "meta") is None


async def test_missing_credential_returns_none() -> None:
    store = _store()
    assert await store.get("tenant-a", "meta") is None


async def test_tenant_a_never_sees_tenant_b_credential() -> None:
    store = _store()
    await store.save("tenant-a", "meta", {"access_token": "a-token", "ad_account_id": "a"})
    await store.save("tenant-b", "meta", {"access_token": "b-token", "ad_account_id": "b"})
    got_a = await store.get("tenant-a", "meta")
    got_b = await store.get("tenant-b", "meta")
    assert got_a["access_token"] == "a-token"
    assert got_b["access_token"] == "b-token"
