"""MCP Host (F1-T5): o servico de IA como CLIENTE de servers MCP externos.

Conecta agentes a ferramentas de servers MCP via Streamable HTTP, autenticando
como cliente OAuth 2.1 (PKCE + Resource Indicators/RFC 8707 + discovery
`.well-known`). Fronteira multi-tenant DURA: o token OAuth e escopado por tenant
(tenant A nunca usa credencial/escopo de B). Conteudo de server/ferramenta e
DADO nao-confiavel (CLAUDE.md); acao com efeito colateral nunca roda autonoma.

Nota de import: este `__init__` so reexporta modulos-folha SEM dependencia de
`ai.config` (catalog/errors). `config.py` importa `ai.mcp.catalog`, entao puxar
`host`/`oauth`/`client` aqui criaria ciclo — importe `McpHost` de
`ai.mcp.host` direto (mesmo padrao de `ai.agents.executor`).
"""

from ai.mcp.catalog import McpServerConfig, load_catalog
from ai.mcp.errors import (
    McpDiscoveryError,
    McpError,
    McpNotAuthorizedError,
    McpOAuthError,
    McpProtocolError,
    McpToolError,
)

__all__ = [
    "McpServerConfig",
    "load_catalog",
    "McpError",
    "McpNotAuthorizedError",
    "McpDiscoveryError",
    "McpOAuthError",
    "McpProtocolError",
    "McpToolError",
]
