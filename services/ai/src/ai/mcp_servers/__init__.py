"""Servers MCP de 1a parte (F1-T6): CRM interno + Meta Graph + Runrun.it.

Rodam dentro do mesmo processo `services/ai`, montados via ASGI (sem porta/
rede real — ver `app.py`) e registrados no catalogo do `McpHost` com
`auth_mode="static"` (ver `ai/mcp/catalog.py`). Importe os modulos concretos
direto (`ai.mcp_servers.crm`, `.meta`, `.runrunit`, `.app`) — este `__init__`
fica vazio de proposito para nao criar import circular com `config.py`.
"""
