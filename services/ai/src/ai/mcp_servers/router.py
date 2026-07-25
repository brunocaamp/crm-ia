"""Endpoints de credencial dos providers externos (F1-T6): Meta/Runrun.it.

DIFERENTE do fluxo OAuth do MCP Host (F1-T5): aqui nao ha authorize/callback —
o tenant so cola a credencial obtida fora de banda (token do Meta System User,
App-Key/User-Token do Runrun.it). Mesmo padrao de auth "de rede" que
`/v1/mcp/*` ja usa hoje — so `X-Tenant-Id`, sem guard extra (services/ai nao e
internet-facing; quem protege de verdade e o BFF, atras do qual isto ainda nao
esta — deferido, mesma nota da F1-T5). GET nunca ecoa a credencial de volta.
"""

from typing import Annotated, Literal

from fastapi import APIRouter, Header, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from ai.mcp_servers.credentials import CredentialStore

router = APIRouter()

Provider = Literal["meta", "runrunit"]
_REQUIRED_FIELDS: dict[str, tuple[str, ...]] = {
    "meta": ("access_token", "ad_account_id"),
    "runrunit": ("app_key", "user_token"),
}


class SetCredentialRequest(BaseModel):
    credential: dict[str, str] = Field(default_factory=dict)


def _store(request: Request) -> CredentialStore:
    return request.app.state.credential_store


def _missing_tenant() -> JSONResponse:
    return JSONResponse(
        status_code=400,
        content={
            "error": {
                "message": "header X-Tenant-Id e obrigatorio",
                "type": "invalid_request_error",
                "code": "missing_tenant",
            }
        },
    )


@router.put("/v1/integrations/{provider}/credentials", response_model=None)
async def set_credential(
    provider: Provider,
    body: SetCredentialRequest,
    request: Request,
    x_tenant_id: Annotated[str | None, Header()] = None,
) -> JSONResponse:
    if not x_tenant_id:
        return _missing_tenant()
    missing = [f for f in _REQUIRED_FIELDS[provider] if not body.credential.get(f)]
    if missing:
        return JSONResponse(
            status_code=400,
            content={
                "error": {
                    "message": f"campos obrigatorios ausentes: {', '.join(missing)}",
                    "type": "invalid_request_error",
                    "code": "invalid_credential",
                }
            },
        )
    await _store(request).save(x_tenant_id, provider, body.credential)
    return JSONResponse(content={"status": "saved", "provider": provider})


@router.delete("/v1/integrations/{provider}/credentials", response_model=None)
async def delete_credential(
    provider: Provider,
    request: Request,
    x_tenant_id: Annotated[str | None, Header()] = None,
) -> JSONResponse:
    if not x_tenant_id:
        return _missing_tenant()
    await _store(request).delete(x_tenant_id, provider)
    return JSONResponse(content={"status": "deleted", "provider": provider})


@router.get("/v1/integrations/{provider}/credentials", response_model=None)
async def get_credential_status(
    provider: Provider,
    request: Request,
    x_tenant_id: Annotated[str | None, Header()] = None,
) -> JSONResponse:
    if not x_tenant_id:
        return _missing_tenant()
    credential = await _store(request).get(x_tenant_id, provider)
    return JSONResponse(content={"provider": provider, "configured": credential is not None})
