"""Endpoints HTTP do MCP Host (F1-T5).

Fluxo OAuth de duas pernas + descoberta/execucao de tools, tudo escopado por
tenant (`X-Tenant-Id` obrigatorio — MENOS no callback, que recupera o tenant
pelo `state` do fluxo). Erros no mesmo formato OpenAI do gateway.

Execucao de ferramenta com efeito colateral e HUMANA e exige `confirm=true`
(CLAUDE.md: efeito colateral nunca autonomo). Read-only executa direto.
"""

import logging
from typing import Annotated, Any

from fastapi import APIRouter, Header, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from ai.gateway.schemas import ErrorBody, ErrorResponse
from ai.mcp.client import namespaced_tool_name
from ai.mcp.errors import (
    McpDiscoveryError,
    McpError,
    McpNotAuthorizedError,
    McpOAuthError,
    McpProtocolError,
    McpToolError,
)
from ai.mcp.host import McpHost

logger = logging.getLogger(__name__)
router = APIRouter()


class McpToolCallRequest(BaseModel):
    arguments: dict[str, Any] = Field(default_factory=dict)
    # Efeito colateral exige confirm=true (a confirmacao HUMANA). Read-only ignora.
    confirm: bool = False


def _host(request: Request) -> McpHost:
    return request.app.state.mcp_host


def _error(status: int, *, message: str, error_type: str, code: str) -> JSONResponse:
    body = ErrorResponse(error=ErrorBody(message=message, type=error_type, code=code))
    return JSONResponse(status_code=status, content=body.model_dump())


def _missing_tenant() -> JSONResponse:
    return _error(
        400,
        message="header X-Tenant-Id e obrigatorio (contexto multi-tenant)",
        error_type="invalid_request_error",
        code="missing_tenant",
    )


def _map_mcp_error(error: McpError) -> JSONResponse:
    # Ordem: subclasses antes da base (McpError generico = server fora do catalogo).
    if isinstance(error, McpNotAuthorizedError):
        return _error(401, message=error.detail, error_type="mcp_error", code="mcp_not_authorized")
    if isinstance(error, McpOAuthError):
        return _error(400, message=error.detail, error_type="mcp_error", code="mcp_oauth_error")
    if isinstance(error, McpDiscoveryError):
        return _error(502, message=error.detail, error_type="mcp_error", code="mcp_discovery_error")
    if isinstance(error, McpProtocolError):
        return _error(502, message=error.detail, error_type="mcp_error", code="mcp_protocol_error")
    if isinstance(error, McpToolError):
        return _error(400, message=error.detail, error_type="mcp_error", code="mcp_tool_error")
    return _error(404, message=error.detail, error_type="mcp_error", code="mcp_server_not_found")


@router.get("/v1/mcp/servers")
async def list_servers(
    request: Request,
    x_tenant_id: Annotated[str | None, Header()] = None,
) -> JSONResponse:
    if not x_tenant_id:
        return _missing_tenant()
    host = _host(request)
    data = []
    for server in host.servers():
        authorized = await host.is_authorized(tenant_id=x_tenant_id, server_id=server.id)
        data.append(
            {
                "id": server.id,
                "url": server.url,
                "scopes": list(server.scopes),
                "authorized": authorized,
            }
        )
    return JSONResponse(content={"object": "list", "data": data})


@router.post("/v1/mcp/servers/{server_id}/authorize", response_model=None)
async def authorize(
    server_id: str,
    request: Request,
    x_tenant_id: Annotated[str | None, Header()] = None,
) -> JSONResponse:
    if not x_tenant_id:
        return _missing_tenant()
    try:
        url = await _host(request).begin_authorization(tenant_id=x_tenant_id, server_id=server_id)
    except McpError as error:
        return _map_mcp_error(error)
    return JSONResponse(content={"authorization_url": url})


@router.get("/v1/mcp/oauth/callback", response_model=None)
async def oauth_callback(
    request: Request,
    state: str | None = None,
    code: str | None = None,
    error: str | None = None,
) -> JSONResponse:
    # SEM X-Tenant-Id: o tenant vem do `state` do fluxo (gravado no initiate).
    if error:
        return _error(
            400,
            message="autorizacao negada no provedor OAuth",
            error_type="mcp_error",
            code="oauth_denied",
        )
    if not state or not code:
        return _error(
            400,
            message="callback exige 'state' e 'code'",
            error_type="invalid_request_error",
            code="invalid_callback",
        )
    try:
        _tenant_id, resolved_server = await _host(request).complete_authorization(
            state=state, code=code
        )
    except McpError as mcp_error:
        return _map_mcp_error(mcp_error)
    return JSONResponse(content={"status": "authorized", "server": resolved_server})


@router.delete("/v1/mcp/servers/{server_id}/authorization", response_model=None)
async def deauthorize(
    server_id: str,
    request: Request,
    x_tenant_id: Annotated[str | None, Header()] = None,
) -> JSONResponse:
    """Revoga (localmente) o token MCP do tenant — controle do usuario."""
    if not x_tenant_id:
        return _missing_tenant()
    try:
        await _host(request).deauthorize(tenant_id=x_tenant_id, server_id=server_id)
    except McpError as error:
        return _map_mcp_error(error)
    return JSONResponse(content={"status": "revoked", "server": server_id})


@router.get("/v1/mcp/servers/{server_id}/tools", response_model=None)
async def list_tools(
    server_id: str,
    request: Request,
    x_tenant_id: Annotated[str | None, Header()] = None,
) -> JSONResponse:
    if not x_tenant_id:
        return _missing_tenant()
    try:
        tools = await _host(request).list_tools(tenant_id=x_tenant_id, server_id=server_id)
    except McpError as error:
        return _map_mcp_error(error)
    return JSONResponse(
        content={
            "object": "list",
            "data": [
                {
                    "name": namespaced_tool_name(server_id, t.name),
                    "server_tool": t.name,
                    "description": t.description,
                    "read_only": t.read_only,
                    "requires_confirmation": not t.read_only,
                }
                for t in tools
            ],
        }
    )


@router.post("/v1/mcp/servers/{server_id}/tools/{tool_name}/call", response_model=None)
async def call_tool(
    server_id: str,
    tool_name: str,
    body: McpToolCallRequest,
    request: Request,
    x_tenant_id: Annotated[str | None, Header()] = None,
) -> JSONResponse:
    """Execucao HUMANA de ferramenta. Efeito colateral exige `confirm=true`.

    SINK DE ACAO COM EFEITO COLATERAL (ponto de revisao humana do CLAUDE.md): o
    AI service nao distingue humano de agente — o human-in-the-loop REAL e
    garantido no BFF (NestJS). Este endpoint e interno (atras do BFF) e NUNCA
    pode ser exposto a agentes/publico.
    """
    if not x_tenant_id:
        return _missing_tenant()
    host = _host(request)
    try:
        tools = await host.list_tools(tenant_id=x_tenant_id, server_id=server_id)
    except McpError as error:
        return _map_mcp_error(error)

    target = next((t for t in tools if t.name == tool_name), None)
    if target is None:
        return _error(
            404,
            message=f"ferramenta '{tool_name}' nao existe no server '{server_id}'",
            error_type="invalid_request_error",
            code="tool_not_found",
        )
    if not target.read_only and not body.confirm:
        # Fronteira dura: efeito colateral NUNCA executa sem confirmacao humana.
        return _error(
            409,
            message="ferramenta com efeito colateral: reenvie com confirm=true para executar",
            error_type="invalid_request_error",
            code="confirmation_required",
        )
    try:
        result = await host.call_tool(
            tenant_id=x_tenant_id, server_id=server_id, name=tool_name, arguments=body.arguments
        )
    except McpError as error:
        return _map_mcp_error(error)
    return JSONResponse(content={"result": result})
