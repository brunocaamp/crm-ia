"""Adapter Runrun.it (leitura de tarefas) — F1-T6.

So leitura: list_tasks, get_task. Credencial por tenant (`CredentialStore`:
`{app_key, user_token}` — colada via `PUT /v1/integrations/runrunit/
credentials`, sem dance OAuth). Mesmo padrao de backoff (`ratelimit.py`) +
cache Redis (`cache.py`) do adapter Meta.

Nota honesta: os nomes de campo/endpoint seguem a API v1.0 do Runrun.it
documentada publicamente (`App-Key`/`User-Token` como headers de auth) — sem
credencial real disponivel neste ambiente, os testes usam
`httpx.MockTransport`; validar contra uma conta de teste real e o proximo
passo natural fora desta tarefa.
"""

import asyncio
import json
from collections.abc import Awaitable, Callable

import httpx
import redis.asyncio as redis

from ai.mcp_servers.cache import cache_key, cached_json
from ai.mcp_servers.credentials import CredentialStore
from ai.mcp_servers.dispatch import ServerTool, ToolExecutionError
from ai.mcp_servers.ratelimit import request_with_backoff

PROVIDER = "runrunit"
API_BASE_URL = "https://runrun.it/api/v1.0"
DEFAULT_CACHE_TTL_SECONDS = 300


async def _get_credential(store: CredentialStore, tenant_id: str) -> dict[str, str]:
    credential = await store.get(tenant_id, PROVIDER)
    if not credential or not credential.get("app_key") or not credential.get("user_token"):
        raise ToolExecutionError(
            "tenant sem credencial do Runrun.it configurada — "
            "use PUT /v1/integrations/runrunit/credentials"
        )
    return credential


async def _get(
    http: httpx.AsyncClient,
    redis_client: redis.Redis,
    tenant_id: str,
    credential: dict[str, str],
    endpoint: str,
    params: dict[str, str],
    cache_ttl_seconds: int,
    backoff_sleep: Callable[[float], Awaitable[None]],
) -> dict:
    key = cache_key(PROVIDER, tenant_id, endpoint, params)

    async def fetch() -> dict:
        async def do_request() -> httpx.Response:
            return await http.get(
                f"{API_BASE_URL}/{endpoint}",
                params=params,
                headers={
                    "App-Key": credential["app_key"],
                    "User-Token": credential["user_token"],
                },
            )

        try:
            response = await request_with_backoff(do_request, sleep=backoff_sleep)
        except httpx.HTTPError as error:
            raise ToolExecutionError("falha de rede ao falar com o Runrun.it") from error
        if response.status_code >= 400:
            raise ToolExecutionError(f"Runrun.it API respondeu HTTP {response.status_code}")
        return response.json()

    return await cached_json(redis_client, key, cache_ttl_seconds, fetch)


def build_tools(
    *,
    http: httpx.AsyncClient,
    redis_client: redis.Redis,
    credentials: CredentialStore,
    cache_ttl_seconds: int = DEFAULT_CACHE_TTL_SECONDS,
    # Injetavel nos testes p/ nao depender de tempo real durante o backoff.
    backoff_sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
) -> tuple[ServerTool, ...]:
    async def list_tasks(tenant_id: str, arguments: dict) -> str:
        credential = await _get_credential(credentials, tenant_id)
        params: dict[str, str] = {}
        if arguments.get("state"):
            params["state"] = str(arguments["state"])
        if arguments.get("board_id"):
            params["board_id"] = str(arguments["board_id"])
        data = await _get(
            http,
            redis_client,
            tenant_id,
            credential,
            "tasks",
            params,
            cache_ttl_seconds,
            backoff_sleep,
        )
        return json.dumps(data, ensure_ascii=False)

    async def get_task(tenant_id: str, arguments: dict) -> str:
        task_id = arguments.get("task_id")
        if not task_id:
            raise ToolExecutionError("parametro 'task_id' e obrigatorio")
        credential = await _get_credential(credentials, tenant_id)
        data = await _get(
            http,
            redis_client,
            tenant_id,
            credential,
            f"tasks/{task_id}",
            {},
            cache_ttl_seconds,
            backoff_sleep,
        )
        return json.dumps(data, ensure_ascii=False)

    return (
        ServerTool(
            name="list_tasks",
            description=(
                "Lista tarefas do Runrun.it do workspace conectado para este tenant. Use "
                "para 'quais tarefas estao abertas', 'o que esta em andamento'. Parametros "
                "opcionais: 'state' (ex.: 'open','closed','delayed'), 'board_id' (filtra por "
                "board). Somente leitura. Erros possiveis: tenant sem credencial "
                "configurada; rate limit da API (backoff automatico ja aplicado)."
            ),
            input_schema={
                "type": "object",
                "properties": {
                    "state": {"type": "string"},
                    "board_id": {"type": "string"},
                },
            },
            read_only=True,
            handler=list_tasks,
        ),
        ServerTool(
            name="get_task",
            description=(
                "Retorna o detalhe de uma tarefa do Runrun.it pelo id. Use apos list_tasks "
                "para aprofundar numa tarefa especifica. Parametro obrigatorio: 'task_id'. "
                "Somente leitura. Erros possiveis: task_id ausente; tenant sem credencial "
                "configurada."
            ),
            input_schema={
                "type": "object",
                "properties": {"task_id": {"type": "string"}},
                "required": ["task_id"],
            },
            read_only=True,
            handler=get_task,
        ),
    )
