"""Catalogo estatico de servers MCP (F1-T5), env-driven.

Segue o padrao de `ProviderSettings`/`tenant_tier_overrides` (config.py): um JSON
em env descreve QUAIS servers existem. O isolamento por tenant NAO vem do
catalogo — vem do token OAuth, gravado por tenant (ver `tokens.py`). Registro
dinamico por-tenant (DB) fica fora de escopo (o AI service e Redis-only).

`AI_MCP_SERVERS` = lista JSON de objetos:
  [{"id":"demo","url":"https://mcp.example.com/mcp","client_id":"cid",
    "client_secret":"sec","scopes":["read"],"resource":"https://.../mcp"}]
`resource` (RFC 8707) default = `url`. `client_secret` opcional (client publico
usa so PKCE). Segredos NUNCA aparecem em repr/log.

`auth_mode` (F1-T6): "oauth" (default, F1-T5, intocado) exige o dance
authorize->callback. "static" e para servers DE PRIMEIRA PARTE sem
Authorization Server de verdade (nosso proprio server MCP do CRM, e os
bridges de Meta/Runrun.it) — sem discovery/PKCE, o `static_token` e usado
direto como bearer para QUALQUER tenant (nao ha "autorizacao por tenant" aqui;
o escopo por tenant vem do header X-Tenant-Id, ver `client.py`/`host.py`).
"""

import json
from dataclasses import dataclass
from typing import Literal

AuthMode = Literal["oauth", "static"]


@dataclass(frozen=True)
class McpServerConfig:
    id: str
    url: str  # endpoint MCP (Streamable HTTP)
    client_id: str
    # URI canonica do recurso (RFC 8707) — binda o token a ESTE server.
    resource: str
    scopes: tuple[str, ...] = ()
    client_secret: str | None = None
    # Allowlist opcional de Authorization Servers (issuer URLs). Se preenchida,
    # a discovery so aceita um AS listado aqui — impede que um server MCP
    # comprometido aponte o `.well-known` para um AS malicioso e colha o
    # client_secret. Vazia = confia no AS descoberto (catalogo e admin-only + TLS).
    allowed_auth_servers: tuple[str, ...] = ()
    auth_mode: AuthMode = "oauth"
    # Bearer fixo p/ servers auth_mode="static" (nunca aparece em repr/log).
    static_token: str | None = None

    def __repr__(self) -> str:  # nunca vazar segredo em log/trace de erro
        return (
            f"McpServerConfig(id={self.id!r}, url={self.url!r}, "
            f"client_id={self.client_id!r}, resource={self.resource!r}, "
            f"scopes={self.scopes!r}, client_secret="
            f"{'***' if self.client_secret else None}, auth_mode={self.auth_mode!r}, "
            f"static_token={'***' if self.static_token else None})"
        )

    @property
    def scope_str(self) -> str:
        return " ".join(self.scopes)


def _one(raw: dict) -> McpServerConfig:
    for key in ("id", "url", "client_id"):
        if not raw.get(key):
            raise ValueError(f"server MCP sem campo obrigatorio {key!r}: {raw.get('id') or raw!r}")
    scopes = raw.get("scopes") or []
    if not isinstance(scopes, list):
        raise ValueError(f"'scopes' do server {raw['id']!r} deve ser lista")
    allowed = raw.get("authorization_servers") or []
    if not isinstance(allowed, list):
        raise ValueError(f"'authorization_servers' do server {raw['id']!r} deve ser lista")
    auth_mode = raw.get("auth_mode") or "oauth"
    if auth_mode not in ("oauth", "static"):
        raise ValueError(f"'auth_mode' invalido no server {raw['id']!r}: {auth_mode!r}")
    static_token = str(raw["static_token"]) if raw.get("static_token") else None
    if auth_mode == "static" and not static_token:
        raise ValueError(f"server {raw['id']!r} com auth_mode='static' exige 'static_token'")
    return McpServerConfig(
        id=str(raw["id"]),
        url=str(raw["url"]),
        client_id=str(raw["client_id"]),
        # default do recurso = a propria URL do server (RFC 8707).
        resource=str(raw.get("resource") or raw["url"]),
        scopes=tuple(str(s) for s in scopes),
        client_secret=(str(raw["client_secret"]) if raw.get("client_secret") else None),
        allowed_auth_servers=tuple(str(a) for a in allowed),
        auth_mode=auth_mode,
        static_token=static_token,
    )


def load_catalog(raw: str | None) -> dict[str, McpServerConfig]:
    """Parse do `AI_MCP_SERVERS`. Vazio → catalogo vazio (feature desligada)."""
    if not raw:
        return {}
    parsed = json.loads(raw)
    if not isinstance(parsed, list):
        raise ValueError("AI_MCP_SERVERS deve ser uma lista JSON de servers")
    catalog: dict[str, McpServerConfig] = {}
    for item in parsed:
        if not isinstance(item, dict):
            raise ValueError("cada server em AI_MCP_SERVERS deve ser um objeto JSON")
        server = _one(item)
        if server.id in catalog:
            raise ValueError(f"server MCP duplicado no catalogo: {server.id}")
        catalog[server.id] = server
    return catalog
