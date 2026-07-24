"""Cliente OAuth 2.1 para o MCP Host (F1-T5).

Fluxo de authorization code + PKCE (S256) com Resource Indicators (RFC 8707) e
discovery `.well-known` (RFC 9728 protected-resource → RFC 8414 auth-server).
Client pre-configurado no catalogo (sem Dynamic Client Registration nesta fase).

Puro/injetavel: toda I/O passa por um `httpx.AsyncClient` recebido — os testes
usam `httpx.MockTransport`, sem AS real. Erros SEMPRE sanitizados: nunca ecoam o
corpo cru do AS (pode conter token/segredo) — so status/curto no `detail`.
"""

import base64
import hashlib
import secrets
import time
from dataclasses import dataclass
from urllib.parse import urlencode, urlsplit, urlunsplit

import httpx

from ai.mcp.catalog import McpServerConfig
from ai.mcp.errors import McpDiscoveryError, McpOAuthError

# Folga p/ considerar o token "expirado" antes da hora (evita corrida na borda).
_EXPIRY_SKEW_SECONDS = 30.0


@dataclass(frozen=True)
class AuthServerMetadata:
    authorization_endpoint: str
    token_endpoint: str
    issuer: str


@dataclass(frozen=True)
class OAuthToken:
    access_token: str
    token_type: str
    refresh_token: str | None
    expires_at: float | None  # epoch seconds; None = sem expiracao anunciada
    scope: str | None

    def is_expired(self, *, now: float | None = None) -> bool:
        if self.expires_at is None:
            return False
        return (now or time.time()) >= self.expires_at - _EXPIRY_SKEW_SECONDS

    def __repr__(self) -> str:  # nunca vazar tokens em log/trace
        return (
            f"OAuthToken(token_type={self.token_type!r}, access_token='***', "
            f"refresh_token={'***' if self.refresh_token else None}, "
            f"expires_at={self.expires_at!r}, scope={self.scope!r})"
        )


# --------------------------------------------------------------------- PKCE


def _b64url(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def new_pkce_pair() -> tuple[str, str]:
    """(code_verifier, code_challenge) — S256. Verifier com 43 chars URL-safe."""
    verifier = secrets.token_urlsafe(32)
    challenge = _b64url(hashlib.sha256(verifier.encode("ascii")).digest())
    return verifier, challenge


def new_state() -> str:
    """State opaco e imprevisivel — chave do fluxo no Redis + anti-CSRF."""
    return secrets.token_urlsafe(32)


# ---------------------------------------------------------------- discovery


def _well_known(base_url: str, name: str) -> str:
    # Metadata fica na ORIGEM do recurso/AS: scheme://host/.well-known/{name}.
    # (discovery path-aware de RFC 8414 fica simplificada — caso comum do MCP.)
    parts = urlsplit(base_url)
    return urlunsplit((parts.scheme, parts.netloc, f"/.well-known/{name}", "", ""))


async def _fetch_json(http: httpx.AsyncClient, url: str, what: str) -> dict:
    try:
        resp = await http.get(url, headers={"Accept": "application/json"})
    except httpx.HTTPError as error:
        raise McpDiscoveryError(f"falha de rede na discovery de {what}") from error
    if resp.status_code != 200:
        raise McpDiscoveryError(f"discovery de {what} respondeu {resp.status_code}")
    try:
        body = resp.json()
    except ValueError as error:
        raise McpDiscoveryError(f"discovery de {what} nao retornou JSON") from error
    if not isinstance(body, dict):
        raise McpDiscoveryError(f"discovery de {what} com formato inesperado")
    return body


async def discover(server: McpServerConfig, http: httpx.AsyncClient) -> AuthServerMetadata:
    """RFC 9728 (protected-resource) → RFC 8414 (authorization-server).

    O AS e DECLARADO pelo server MCP (metadata do recurso). Como enviaremos o
    client_secret ao token_endpoint dessa cadeia, endurecemos: (a) allowlist
    opcional do catalogo (`allowed_auth_servers`); (b) validacao RFC 8414 de que
    `issuer` == a URL de discovery do AS. Assim um server comprometido nao
    redireciona a credencial para um AS arbitrario sem ser barrado/detectado.
    """
    prm = await _fetch_json(
        http, _well_known(server.url, "oauth-protected-resource"), "recurso protegido"
    )
    auth_servers = prm.get("authorization_servers")
    if not isinstance(auth_servers, list) or not auth_servers:
        raise McpDiscoveryError("metadata do recurso sem 'authorization_servers'")
    as_url = str(auth_servers[0])
    if server.allowed_auth_servers and as_url not in server.allowed_auth_servers:
        raise McpDiscoveryError("authorization server nao esta na allowlist do catalogo")

    asm = await _fetch_json(
        http, _well_known(as_url, "oauth-authorization-server"), "authorization server"
    )
    authz = asm.get("authorization_endpoint")
    token = asm.get("token_endpoint")
    if not authz or not token:
        raise McpDiscoveryError("metadata do AS sem authorization_endpoint/token_endpoint")
    # RFC 8414: quando presente, o issuer DEVE ser identico a URL de discovery.
    issuer = asm.get("issuer")
    if issuer is not None and str(issuer) != as_url:
        raise McpDiscoveryError("issuer do AS diverge da URL de discovery (RFC 8414)")
    return AuthServerMetadata(
        authorization_endpoint=str(authz),
        token_endpoint=str(token),
        issuer=str(issuer or as_url),
    )


# ------------------------------------------------------------ authorization


def build_authorization_url(
    meta: AuthServerMetadata,
    server: McpServerConfig,
    *,
    redirect_uri: str,
    state: str,
    code_challenge: str,
) -> str:
    """URL p/ o humano consentir. `resource` (RFC 8707) binda o token ao server."""
    params = {
        "response_type": "code",
        "client_id": server.client_id,
        "redirect_uri": redirect_uri,
        "state": state,
        "code_challenge": code_challenge,
        "code_challenge_method": "S256",
        "resource": server.resource,
    }
    if server.scope_str:
        params["scope"] = server.scope_str
    return f"{meta.authorization_endpoint}?{urlencode(params)}"


# ----------------------------------------------------------------- tokens


def _parse_token(body: dict) -> OAuthToken:
    access = body.get("access_token")
    if not access:
        raise McpOAuthError("resposta de token sem access_token")
    expires_in = body.get("expires_in")
    expires_at = time.time() + float(expires_in) if expires_in is not None else None
    return OAuthToken(
        access_token=str(access),
        token_type=str(body.get("token_type") or "Bearer"),
        refresh_token=(str(body["refresh_token"]) if body.get("refresh_token") else None),
        expires_at=expires_at,
        scope=(str(body["scope"]) if body.get("scope") else None),
    )


async def _token_request(
    http: httpx.AsyncClient, meta: AuthServerMetadata, server: McpServerConfig, data: dict[str, str]
) -> OAuthToken:
    headers = {"Accept": "application/json", "Content-Type": "application/x-www-form-urlencoded"}
    # Client confidencial (com secret) usa HTTP Basic; publico usa so PKCE.
    auth = (server.client_id, server.client_secret) if server.client_secret else None
    try:
        resp = await http.post(meta.token_endpoint, data=data, headers=headers, auth=auth)
    except httpx.HTTPError as error:
        raise McpOAuthError("falha de rede no endpoint de token") from error
    if resp.status_code != 200:
        # sanitizado: corpo cru pode conter token/segredo — nunca ecoar.
        raise McpOAuthError(f"endpoint de token respondeu {resp.status_code}")
    try:
        body = resp.json()
    except ValueError as error:
        raise McpOAuthError("endpoint de token nao retornou JSON") from error
    return _parse_token(body)


async def exchange_code(
    meta: AuthServerMetadata,
    server: McpServerConfig,
    http: httpx.AsyncClient,
    *,
    code: str,
    code_verifier: str,
    redirect_uri: str,
) -> OAuthToken:
    data = {
        "grant_type": "authorization_code",
        "code": code,
        "redirect_uri": redirect_uri,
        "client_id": server.client_id,
        "code_verifier": code_verifier,
        "resource": server.resource,
    }
    return await _token_request(http, meta, server, data)


async def refresh(
    meta: AuthServerMetadata,
    server: McpServerConfig,
    http: httpx.AsyncClient,
    *,
    refresh_token: str,
) -> OAuthToken:
    data = {
        "grant_type": "refresh_token",
        "refresh_token": refresh_token,
        "client_id": server.client_id,
        "resource": server.resource,
    }
    if server.scope_str:
        data["scope"] = server.scope_str
    return await _token_request(http, meta, server, data)
