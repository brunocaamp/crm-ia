"""Erros tipados do MCP Host (F1-T5).

Mensagens SEMPRE curtas e sanitizadas — nunca ecoam corpo cru de server/AS nem
segredos (mesmo principio do gateway: erro de provedor nao vaza credencial). O
`detail` e o texto seguro exibivel; o corpo cru do server/AS nunca e logado nem
propagado (so status/curto), pois pode conter token/PII.
"""


class McpError(Exception):
    """Base dos erros de MCP. `detail` e a mensagem segura (sanitizada)."""

    def __init__(self, detail: str) -> None:
        self.detail = detail
        super().__init__(detail)


class McpNotAuthorizedError(McpError):
    """Sem token valido para (tenant, server) — precisa (re)autorizar via OAuth."""


class McpDiscoveryError(McpError):
    """Falha ao descobrir metadata OAuth (RFC 9728 / RFC 8414) do server."""


class McpOAuthError(McpError):
    """Falha no fluxo OAuth (troca de code, refresh, state invalido)."""


class McpProtocolError(McpError):
    """Resposta MCP malformada ou erro de transporte (Streamable HTTP)."""


class McpToolError(McpError):
    """O server MCP devolveu erro ao executar a ferramenta. Volta ao agente
    como DADO (nunca quebra o loop)."""
