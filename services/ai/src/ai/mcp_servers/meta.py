"""Adapter Meta Graph API (Insights/Ads, leitura) — F1-T6.

So leitura: get_ad_account_insights, list_campaigns, list_ads. Credencial por
tenant (`CredentialStore`: `{access_token, ad_account_id}` — colada via
`PUT /v1/integrations/meta/credentials`, sem dance OAuth). Backoff em
429/5xx (`ratelimit.py`) + cache Redis (`cache.py`) reduzem chamada repetida e
respeitam o rate-limit do Graph API.

Nota honesta: os nomes de campo/endpoint sao os documentados publicamente mais
comuns do Graph API (insights/campaigns/ads) — sem credencial real disponivel
neste ambiente para validar contra conta live, os testes usam
`httpx.MockTransport` (mesma filosofia da F1-T5); validar contra uma conta de
teste real e o proximo passo natural fora desta tarefa.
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

PROVIDER = "meta"
GRAPH_BASE_URL = "https://graph.facebook.com/v21.0"
DEFAULT_CACHE_TTL_SECONDS = 300


async def _get_credential(store: CredentialStore, tenant_id: str) -> dict[str, str]:
    credential = await store.get(tenant_id, PROVIDER)
    if not credential or not credential.get("access_token") or not credential.get("ad_account_id"):
        raise ToolExecutionError(
            "tenant sem credencial do Meta Ads configurada — "
            "use PUT /v1/integrations/meta/credentials"
        )
    return credential


async def _get(
    http: httpx.AsyncClient,
    redis_client: redis.Redis,
    tenant_id: str,
    access_token: str,
    endpoint: str,
    params: dict[str, str],
    cache_ttl_seconds: int,
    backoff_sleep: Callable[[float], Awaitable[None]],
) -> dict:
    key = cache_key(PROVIDER, tenant_id, endpoint, params)

    async def fetch() -> dict:
        async def do_request() -> httpx.Response:
            return await http.get(
                f"{GRAPH_BASE_URL}/{endpoint}", params={**params, "access_token": access_token}
            )

        try:
            response = await request_with_backoff(do_request, sleep=backoff_sleep)
        except httpx.HTTPError as error:
            raise ToolExecutionError("falha de rede ao falar com o Meta Graph API") from error
        if response.status_code >= 400:
            raise ToolExecutionError(f"Meta Graph API respondeu HTTP {response.status_code}")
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
    async def get_insights(tenant_id: str, arguments: dict) -> str:
        credential = await _get_credential(credentials, tenant_id)
        params = {
            "fields": str(arguments.get("fields") or "impressions,clicks,spend,ctr"),
            "date_preset": str(arguments.get("date_preset") or "last_7d"),
        }
        data = await _get(
            http,
            redis_client,
            tenant_id,
            credential["access_token"],
            f"act_{credential['ad_account_id']}/insights",
            params,
            cache_ttl_seconds,
            backoff_sleep,
        )
        return json.dumps(data, ensure_ascii=False)

    async def list_campaigns(tenant_id: str, arguments: dict) -> str:
        credential = await _get_credential(credentials, tenant_id)
        params = {
            "fields": str(arguments.get("fields") or "id,name,status,objective"),
            "limit": str(arguments.get("limit") or 25),
        }
        data = await _get(
            http,
            redis_client,
            tenant_id,
            credential["access_token"],
            f"act_{credential['ad_account_id']}/campaigns",
            params,
            cache_ttl_seconds,
            backoff_sleep,
        )
        return json.dumps(data, ensure_ascii=False)

    async def list_ads(tenant_id: str, arguments: dict) -> str:
        credential = await _get_credential(credentials, tenant_id)
        params = {
            "fields": str(arguments.get("fields") or "id,name,status,campaign_id"),
            "limit": str(arguments.get("limit") or 25),
        }
        campaign_id = arguments.get("campaign_id")
        endpoint = f"{campaign_id}/ads" if campaign_id else f"act_{credential['ad_account_id']}/ads"
        data = await _get(
            http,
            redis_client,
            tenant_id,
            credential["access_token"],
            endpoint,
            params,
            cache_ttl_seconds,
            backoff_sleep,
        )
        return json.dumps(data, ensure_ascii=False)

    return (
        ServerTool(
            name="get_ad_account_insights",
            description=(
                "Retorna metricas de performance (impressoes, cliques, gasto, CTR) da conta "
                "de anuncios do Meta conectada para este tenant. Use para 'como estao as "
                "campanhas', 'quanto gastamos', 'qual o CTR'. Parametros opcionais: 'fields' "
                "(CSV de campos do Graph API, default 'impressions,clicks,spend,ctr'), "
                "'date_preset' (ex.: 'today','yesterday','last_7d','last_30d', default "
                "'last_7d'). NAO cria/altera campanha — somente leitura. Erros possiveis: "
                "tenant sem credencial configurada; rate limit do Graph API (backoff "
                "automatico ja aplicado antes de chegar aqui)."
            ),
            input_schema={
                "type": "object",
                "properties": {
                    "fields": {"type": "string"},
                    "date_preset": {"type": "string"},
                },
            },
            read_only=True,
            handler=get_insights,
        ),
        ServerTool(
            name="list_campaigns",
            description=(
                "Lista as campanhas da conta de anuncios do Meta conectada para este tenant "
                "(id, nome, status, objetivo). Use para 'quais campanhas existem', 'quais "
                "estao ativas'. Parametros opcionais: 'fields' (CSV, default "
                "'id,name,status,objective'), 'limit' (default 25). Somente leitura. Erros "
                "possiveis: tenant sem credencial configurada."
            ),
            input_schema={
                "type": "object",
                "properties": {
                    "fields": {"type": "string"},
                    "limit": {"type": "integer"},
                },
            },
            read_only=True,
            handler=list_campaigns,
        ),
        ServerTool(
            name="list_ads",
            description=(
                "Lista os anuncios (ads) da conta conectada ou de uma campanha especifica. "
                "Use para 'quais anuncios existem nessa campanha'. Parametros opcionais: "
                "'campaign_id' (filtra por campanha; sem ele lista da conta toda), 'fields' "
                "(CSV, default 'id,name,status,campaign_id'), 'limit' (default 25). Somente "
                "leitura. Erros possiveis: tenant sem credencial configurada."
            ),
            input_schema={
                "type": "object",
                "properties": {
                    "campaign_id": {"type": "string"},
                    "fields": {"type": "string"},
                    "limit": {"type": "integer"},
                },
            },
            read_only=True,
            handler=list_ads,
        ),
    )
