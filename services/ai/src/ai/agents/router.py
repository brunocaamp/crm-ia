"""Endpoints HTTP dos agentes (F1-T4).

POST /v1/agents/{name}/run — executa um agente (X-Tenant-Id obrigatorio; input
validado contra o input_schema do agente). GET /v1/agents — identidade +
contrato de I/O de cada agente (descoberta A2A). Erros no mesmo formato OpenAI
do gateway.
"""

from dataclasses import asdict
from typing import Annotated

from fastapi import APIRouter, Header, Request
from fastapi.responses import JSONResponse
from pydantic import ValidationError

from ai.agents.definition import AgentDefinition
from ai.agents.executor import AgentExecutor
from ai.agents.registry import AgentRegistry
from ai.agents.schemas import AgentInfo, AgentRunRequest
from ai.agents.tool import summarize_validation_error
from ai.gateway.schemas import ErrorBody, ErrorResponse

router = APIRouter()


def _registry(request: Request) -> AgentRegistry:
    return request.app.state.agent_registry


def _executor(request: Request) -> AgentExecutor:
    return request.app.state.agent_executor


def _error(status: int, *, message: str, error_type: str, code: str) -> JSONResponse:
    body = ErrorResponse(error=ErrorBody(message=message, type=error_type, code=code))
    return JSONResponse(status_code=status, content=body.model_dump())


def _agent_info(agent: AgentDefinition) -> AgentInfo:
    return AgentInfo(
        name=agent.name,
        description=agent.description,
        model=agent.model,
        input_schema=agent.input_schema.model_json_schema(),
        output_schema=agent.output_schema.model_json_schema(),
        tools=[{"name": t.name, "description": t.description} for t in agent.tools],
        limits=asdict(agent.limits),
    )


@router.get("/v1/agents")
async def list_agents(request: Request) -> dict:
    return {
        "object": "list",
        "data": [_agent_info(agent).model_dump() for agent in _registry(request).list()],
    }


@router.post("/v1/agents/{name}/run", response_model=None)
async def run_agent(
    name: str,
    body: AgentRunRequest,
    request: Request,
    x_tenant_id: Annotated[str | None, Header()] = None,
    x_project_id: Annotated[str | None, Header()] = None,
) -> JSONResponse:
    if not x_tenant_id:
        return _error(
            400,
            message="header X-Tenant-Id e obrigatorio (contexto multi-tenant)",
            error_type="invalid_request_error",
            code="missing_tenant",
        )
    agent = _registry(request).get(name)
    if agent is None:
        return _error(
            404,
            message=f"agente nao encontrado: {name}",
            error_type="invalid_request_error",
            code="agent_not_found",
        )
    try:
        input_data = agent.input_schema.model_validate(body.input)
    except ValidationError as error:
        return _error(
            422,
            message=f"input invalido para o agente: {summarize_validation_error(error)}",
            error_type="invalid_request_error",
            code="invalid_input",
        )
    result = await _executor(request).run(
        agent, input_data, tenant_id=x_tenant_id, project_id=x_project_id
    )
    return JSONResponse(content=result.model_dump(exclude_none=True))
