"""Endpoints HTTP do gateway (interface OpenAI-compatible interna).

Contexto de tenant via headers (X-Tenant-Id obrigatorio — carimbado pelo
OutboundContextService do apps/api; o body fica OpenAI puro). Erros sempre no
formato OpenAI {"error": {message, type, code}} com codigos proprios claros.
"""

from typing import Annotated

from fastapi import APIRouter, Header, Request
from fastapi.responses import JSONResponse, StreamingResponse

from ai.gateway.costs import CostCapExceededError, CostTracker
from ai.gateway.pricing import micro_to_usd
from ai.gateway.routing import (
    MODEL_ROUTES,
    TIERS,
    UnknownEmbeddingModelError,
    UnknownModelError,
)
from ai.gateway.schemas import (
    ChatCompletionRequest,
    EmbeddingRequest,
    ErrorBody,
    ErrorResponse,
)
from ai.gateway.service import (
    AllProvidersFailedError,
    GatewayService,
    NoProviderAvailableError,
    ProviderError,
    RequestContext,
)

router = APIRouter()


def _gateway(request: Request) -> GatewayService:
    return request.app.state.gateway


def _costs(request: Request) -> CostTracker:
    return request.app.state.costs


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


def _map_gateway_error(error: Exception) -> JSONResponse:
    if isinstance(error, CostCapExceededError):
        return _error(
            429,
            message=(
                f"cost cap de {error.scope} atingido "
                f"(usado US$ {micro_to_usd(error.used_micro_usd):.4f} de "
                f"US$ {micro_to_usd(error.cap_micro_usd):.2f}) — "
                "ajuste o cap ou aguarde o proximo ciclo"
            ),
            error_type="cost_cap",
            code="cost_cap_exceeded",
        )
    if isinstance(error, UnknownModelError | UnknownEmbeddingModelError):
        return _error(
            404,
            message=f"modelo/tier desconhecido: {error.model}",
            error_type="invalid_request_error",
            code="model_not_found",
        )
    if isinstance(error, NoProviderAvailableError):
        return _error(
            503,
            message="nenhum provedor com chave configurada para os candidatos deste modelo",
            error_type="gateway_error",
            code="no_provider_available",
        )
    if isinstance(error, AllProvidersFailedError):
        return _error(
            502,
            message=f"todos os provedores candidatos falharam: {'; '.join(error.reasons)}",
            error_type="gateway_error",
            code="all_providers_failed",
        )
    if isinstance(error, ProviderError):  # nao-retryable (bad request no provedor)
        return _error(
            400,
            message=f"request rejeitado pelo provedor {error.provider}: {error.detail}",
            error_type="invalid_request_error",
            code="provider_bad_request",
        )
    raise error


@router.post("/v1/chat/completions", response_model=None)
async def chat_completions(
    body: ChatCompletionRequest,
    request: Request,
    x_tenant_id: Annotated[str | None, Header()] = None,
    x_project_id: Annotated[str | None, Header()] = None,
    x_session_id: Annotated[str | None, Header()] = None,
) -> JSONResponse | StreamingResponse:
    if not x_tenant_id:
        return _missing_tenant()
    if body.stream and body.tools:
        # Function calling em streaming fica fora do escopo (F1-T4): agentes
        # usam o caminho nao-stream. Barrar explicito evita SSE meia-boca.
        return _error(
            400,
            message="streaming com tools nao e suportado; use stream=false",
            error_type="invalid_request_error",
            code="tools_streaming_unsupported",
        )
    ctx = RequestContext(tenant_id=x_tenant_id, project_id=x_project_id, session_id=x_session_id)
    gateway = _gateway(request)

    if body.stream:
        try:
            spec, first, rest = await gateway.open_stream(body, ctx)
        except Exception as error:  # noqa: BLE001 — mapeado para HTTP tipado
            return _map_gateway_error(error)
        return StreamingResponse(
            gateway.render_sse(ctx, spec, first, rest),
            media_type="text/event-stream",
            headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
        )

    try:
        completion = await gateway.complete(body, ctx)
    except Exception as error:  # noqa: BLE001 — mapeado para HTTP tipado
        return _map_gateway_error(error)
    return JSONResponse(content=completion.model_dump(exclude_none=True))


@router.post("/v1/embeddings", response_model=None)
async def embeddings(
    body: EmbeddingRequest,
    request: Request,
    x_tenant_id: Annotated[str | None, Header()] = None,
    x_project_id: Annotated[str | None, Header()] = None,
    x_session_id: Annotated[str | None, Header()] = None,
) -> JSONResponse:
    if not x_tenant_id:
        return _missing_tenant()
    ctx = RequestContext(tenant_id=x_tenant_id, project_id=x_project_id, session_id=x_session_id)
    try:
        response = await _gateway(request).embed(body, ctx)
    except Exception as error:  # noqa: BLE001 — mapeado para HTTP tipado
        return _map_gateway_error(error)
    return JSONResponse(content=response.model_dump(exclude_none=True))


@router.get("/v1/models")
async def list_models(request: Request) -> dict:
    available = _gateway(request).available_providers
    return {
        "object": "list",
        "data": [
            {
                "id": model,
                "object": "model",
                # rotas em ordem de preferencia; "available" = alguma rota
                # tem chave configurada (o fallback escolhe qual em runtime)
                "providers": [route.provider for route in routes],
                "available": any(route.provider in available for route in routes),
            }
            for model, routes in MODEL_ROUTES.items()
        ],
        "tiers": TIERS,
    }


@router.get("/v1/usage", response_model=None)
async def get_usage(
    request: Request,
    tenant_id: str | None = None,
    month: str | None = None,
    project_id: str | None = None,
    session_id: str | None = None,
) -> JSONResponse | dict:
    if not tenant_id:
        return _error(
            400,
            message="query param tenant_id e obrigatorio",
            error_type="invalid_request_error",
            code="missing_tenant",
        )
    return await _costs(request).get_usage(
        tenant_id, month=month, project_id=project_id, session_id=session_id
    )
