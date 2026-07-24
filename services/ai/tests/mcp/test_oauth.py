"""Cliente OAuth 2.1 (F1-T5): PKCE S256, discovery encadeada, RFC 8707."""

import base64
import hashlib
from urllib.parse import parse_qs, urlparse

import httpx
import pytest

from ai.mcp.errors import McpDiscoveryError
from ai.mcp.oauth import (
    AuthServerMetadata,
    build_authorization_url,
    discover,
    exchange_code,
    new_pkce_pair,
    new_state,
    refresh,
)
from tests.mcp.fakes import (
    AS_BASE,
    REDIRECT_URI,
    RESOURCE,
    FakeBackend,
    make_http,
    server_config,
)

pytestmark = pytest.mark.anyio

_META = AuthServerMetadata(
    authorization_endpoint=f"{AS_BASE}/authorize",
    token_endpoint=f"{AS_BASE}/token",
    issuer=AS_BASE,
)


def test_pkce_pair_is_s256() -> None:
    verifier, challenge = new_pkce_pair()
    expected = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest())
    assert challenge == expected.rstrip(b"=").decode()
    assert verifier != challenge


def test_state_is_unpredictable() -> None:
    assert new_state() != new_state()


def test_authorization_url_carries_pkce_resource_state() -> None:
    url = build_authorization_url(
        _META, server_config(), redirect_uri=REDIRECT_URI, state="st-1", code_challenge="chal-1"
    )
    query = parse_qs(urlparse(url).query)
    assert query["response_type"] == ["code"]
    assert query["code_challenge_method"] == ["S256"]
    assert query["code_challenge"] == ["chal-1"]
    assert query["state"] == ["st-1"]
    assert query["resource"] == [RESOURCE]  # RFC 8707 — binda o token ao server
    assert query["scope"] == ["read write"]


async def test_discover_chains_protected_resource_then_auth_server() -> None:
    backend = FakeBackend()
    async with make_http(backend) as http:
        meta = await discover(server_config(), http)
    assert meta.authorization_endpoint == f"{AS_BASE}/authorize"
    assert meta.token_endpoint == f"{AS_BASE}/token"
    assert any(".well-known/oauth-protected-resource" in p for p in backend.paths)
    assert any(".well-known/oauth-authorization-server" in p for p in backend.paths)


async def test_exchange_code_sends_verifier_and_resource() -> None:
    backend = FakeBackend()
    async with make_http(backend) as http:
        token = await exchange_code(
            _META, server_config(), http, code="c1", code_verifier="v1", redirect_uri=REDIRECT_URI
        )
    assert token.access_token == "access-A-1"
    assert token.refresh_token == "refresh-1"
    form = backend.token_requests[0]
    assert form["grant_type"] == "authorization_code"
    assert form["code_verifier"] == "v1"  # PKCE
    assert form["resource"] == RESOURCE  # RFC 8707
    assert form["redirect_uri"] == REDIRECT_URI


async def test_refresh_sends_resource() -> None:
    backend = FakeBackend()
    async with make_http(backend) as http:
        token = await refresh(_META, server_config(), http, refresh_token="rt")
    assert token.access_token == "access-refreshed"
    form = backend.token_requests[0]
    assert form["grant_type"] == "refresh_token"
    assert form["resource"] == RESOURCE


async def test_confidential_client_uses_basic_auth() -> None:
    backend = FakeBackend()
    server = server_config(client_secret="sekret-never-leak")
    async with make_http(backend) as http:
        await exchange_code(
            _META, server, http, code="c", code_verifier="v", redirect_uri=REDIRECT_URI
        )
    header = backend.token_auth_headers[0]
    assert header is not None and header.startswith("Basic ")


async def test_discovery_error_when_no_authorization_servers() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/.well-known/oauth-protected-resource"):
            return httpx.Response(200, json={"resource": RESOURCE})  # sem authorization_servers
        return httpx.Response(404)

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
        with pytest.raises(McpDiscoveryError):
            await discover(server_config(), http)


async def test_discovery_rejects_as_outside_allowlist() -> None:
    # o catalogo restringe os AS aceitos; o AS descoberto nao esta na lista.
    backend = FakeBackend()
    server = server_config(allowed_auth_servers=("https://outro-as.example.com",))
    async with make_http(backend) as http:
        with pytest.raises(McpDiscoveryError):
            await discover(server, http)


async def test_discovery_rejects_issuer_mismatch() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if path.endswith("/.well-known/oauth-protected-resource"):
            return httpx.Response(200, json={"authorization_servers": [AS_BASE]})
        if path.endswith("/.well-known/oauth-authorization-server"):
            return httpx.Response(
                200,
                json={
                    "issuer": "https://atacante.example.com",  # != as_url (RFC 8414)
                    "authorization_endpoint": f"{AS_BASE}/authorize",
                    "token_endpoint": f"{AS_BASE}/token",
                },
            )
        return httpx.Response(404)

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
        with pytest.raises(McpDiscoveryError):
            await discover(server_config(), http)
