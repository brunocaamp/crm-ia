"""Server MCP do CRM interno (F1-T6): projetos/pastas do proprio CRM.

Chama os endpoints internos de `apps/api` (`/internal/crm/*`, atras de
InternalServiceGuard) via httpx — nunca acessa Postgres direto (services/ai e
Redis-only, CLAUDE.md). Read-only: list_projects, get_project, list_folders.
"""

import json

import httpx

from ai.mcp_servers.dispatch import ServerTool, ToolExecutionError


async def _get(
    http: httpx.AsyncClient, base_url: str, internal_token: str, tenant_id: str, path: str
) -> dict | list:
    try:
        response = await http.get(
            f"{base_url}{path}",
            headers={"X-Internal-Token": internal_token, "X-Tenant-Id": tenant_id},
        )
    except httpx.HTTPError as error:
        raise ToolExecutionError("falha de rede ao falar com o apps/api") from error
    if response.status_code == 404:
        raise ToolExecutionError("recurso nao encontrado")
    if response.status_code >= 400:
        raise ToolExecutionError(f"apps/api respondeu HTTP {response.status_code}")
    return response.json()


def build_tools(
    *, http: httpx.AsyncClient, api_base_url: str, internal_token: str
) -> tuple[ServerTool, ...]:
    async def list_projects(tenant_id: str, arguments: dict) -> str:
        data = await _get(http, api_base_url, internal_token, tenant_id, "/internal/crm/projects")
        return json.dumps(data, ensure_ascii=False)

    async def get_project(tenant_id: str, arguments: dict) -> str:
        project_id = arguments.get("project_id")
        if not project_id:
            raise ToolExecutionError("parametro 'project_id' e obrigatorio")
        data = await _get(
            http, api_base_url, internal_token, tenant_id, f"/internal/crm/projects/{project_id}"
        )
        return json.dumps(data, ensure_ascii=False)

    async def list_folders(tenant_id: str, arguments: dict) -> str:
        data = await _get(http, api_base_url, internal_token, tenant_id, "/internal/crm/folders")
        return json.dumps(data, ensure_ascii=False)

    return (
        ServerTool(
            name="list_projects",
            description=(
                "Lista todos os projetos do CRM do tenant atual (id, nome, descricao, "
                "pasta). Use para 'quais projetos existem', 'me mostre os projetos'. Sem "
                "parametros. Somente leitura — nao cria/edita/remove nada."
            ),
            input_schema={"type": "object", "properties": {}},
            read_only=True,
            handler=list_projects,
        ),
        ServerTool(
            name="get_project",
            description=(
                "Retorna o detalhe de um projeto do CRM pelo id. Use apos list_projects "
                "para aprofundar num projeto especifico. Parametro obrigatorio: "
                "'project_id'. Erros possiveis: projeto inexistente ou de outro tenant "
                "(devolvido como 'nao encontrado', nunca vaza dado de outro tenant)."
            ),
            input_schema={
                "type": "object",
                "properties": {"project_id": {"type": "string"}},
                "required": ["project_id"],
            },
            read_only=True,
            handler=get_project,
        ),
        ServerTool(
            name="list_folders",
            description=(
                "Lista as pastas (arvore, formato flat com id+parentId) que organizam os "
                "projetos do CRM do tenant atual. Use para entender a estrutura antes de "
                "perguntar por projetos de uma pasta especifica. Sem parametros. Somente "
                "leitura."
            ),
            input_schema={"type": "object", "properties": {}},
            read_only=True,
            handler=list_folders,
        ),
    )
