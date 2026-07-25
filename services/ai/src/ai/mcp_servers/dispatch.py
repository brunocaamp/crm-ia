"""Dispatcher JSON-RPC generico para os servers MCP de 1a parte (F1-T6).

Fala o MESMO contrato que `ai/mcp/client.py` (F1-T5) ja consome: initialize ->
notifications/initialized -> tools/list -> tools/call, via Streamable HTTP
(JSON-RPC 2.0, resposta `application/json`). Cada server de 1a parte (CRM,
Meta, Runrun.it) e so uma lista de `ServerTool` + um bearer estatico — este
modulo nao conhece nada de negocio, so o wire protocol.

Handler de tool que falha NUNCA vira 500: vira `{content:[...], isError:true}`
(mesmo padrao do `McpToolError` do lado cliente) — erro de negocio e DADO que
volta ao agente, nunca uma excecao HTTP crua.
"""

import logging
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Annotated, Any

from fastapi import APIRouter, Header, Request
from fastapi.responses import JSONResponse

logger = logging.getLogger(__name__)

_PROTOCOL_VERSION = "2025-06-18"


class ToolExecutionError(Exception):
    """Erro de negocio da tool (credencial ausente, upstream 404/429 esgotado,
    etc.) — vira `{content, isError:true}`, nunca uma excecao HTTP crua."""

    def __init__(self, message: str) -> None:
        self.message = message
        super().__init__(message)


# handler(tenant_id, arguments) -> texto de resultado (content). Levanta
# `ToolExecutionError` em falha de negocio esperada.
ToolHandler = Callable[[str, dict[str, Any]], Awaitable[str]]


@dataclass(frozen=True)
class ServerTool:
    name: str
    description: str
    input_schema: dict[str, Any]
    read_only: bool
    handler: ToolHandler


def _rpc_result(msg_id: Any, result: dict[str, Any]) -> JSONResponse:
    return JSONResponse(content={"jsonrpc": "2.0", "id": msg_id, "result": result})


def _rpc_error(msg_id: Any, code: int, message: str) -> JSONResponse:
    return JSONResponse(
        content={"jsonrpc": "2.0", "id": msg_id, "error": {"code": code, "message": message}}
    )


def _tool_error(msg_id: Any, message: str) -> JSONResponse:
    return _rpc_result(msg_id, {"content": [{"type": "text", "text": message}], "isError": True})


def build_dispatch_router(
    *, path: str, tools: tuple[ServerTool, ...], static_token: str
) -> APIRouter:
    """Um endpoint POST `path` falando JSON-RPC/Streamable HTTP p/ `tools`.

    Bearer fixo (`static_token`) autentica o CHAMADOR (nosso proprio
    McpHost) — nao carrega tenant. Tenant vem do header `X-Tenant-Id`
    (obrigatorio em `tools/call`; o McpHost so envia esse header para
    servers `auth_mode="static"`, ver `ai/mcp/host.py`)."""
    router = APIRouter()
    tools_by_name = {t.name: t for t in tools}

    @router.post(path, response_model=None)
    async def handle(
        request: Request,
        authorization: Annotated[str | None, Header()] = None,
        x_tenant_id: Annotated[str | None, Header()] = None,
    ) -> JSONResponse:
        if authorization != f"Bearer {static_token}":
            return JSONResponse(status_code=401, content={"error": "bearer invalido"})

        body = await request.json()
        method = body.get("method")
        msg_id = body.get("id")

        if method == "notifications/initialized":
            return JSONResponse(status_code=202, content={})
        if method == "initialize":
            return _rpc_result(
                msg_id, {"protocolVersion": _PROTOCOL_VERSION, "capabilities": {"tools": {}}}
            )
        if method == "tools/list":
            return _rpc_result(
                msg_id,
                {
                    "tools": [
                        {
                            "name": t.name,
                            "description": t.description,
                            "inputSchema": t.input_schema,
                            "annotations": {"readOnlyHint": t.read_only},
                        }
                        for t in tools
                    ]
                },
            )
        if method == "tools/call":
            params = body.get("params") or {}
            name = params.get("name")
            arguments = params.get("arguments") or {}
            tool = tools_by_name.get(name)
            if tool is None:
                return _tool_error(msg_id, f"tool desconhecida: {name}")
            if not x_tenant_id:
                return _tool_error(msg_id, "header X-Tenant-Id ausente na chamada")
            try:
                text = await tool.handler(x_tenant_id, arguments)
            except ToolExecutionError as error:
                return _tool_error(msg_id, error.message)
            except Exception:
                logger.exception("erro inesperado na tool %s", name)
                return _tool_error(msg_id, "erro interno ao executar a ferramenta")
            return _rpc_result(msg_id, {"content": [{"type": "text", "text": text}]})
        return _rpc_error(msg_id, -32601, f"metodo desconhecido: {method}")

    return router
