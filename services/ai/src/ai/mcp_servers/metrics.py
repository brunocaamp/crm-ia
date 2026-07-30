"""Server MCP interno de metricas (F2-T10): a camada semantica para o agente.

Da ao agente as ferramentas para INVESTIGAR numero — base do "Explain this
metric". Le a mesma camada semantica (F2-T7) que o dashboard (F2-T8/T9) le,
pelos endpoints internos de `apps/api` (`/internal/metrics/*`, atras do
InternalServiceGuard) via httpx — services/ai continua Redis-only e nunca toca
Postgres direto (CLAUDE.md). Se uma tool daqui devolvesse um numero diferente
do da tela, o card teria falhado no proprio proposito.

🔒 100% read-only, e estrutural: nao existe endpoint de escrita sob
`/internal/metrics` (mutacao de vinculo projeto->fonte continua exigindo JWT de
manager), e toda tool declara `read_only=True` — o gate de efeito colateral da
F1-T5 nao tem nada a bloquear aqui.

🔒 O tenant NUNCA vem de argumento de tool: chega no `tenant_id` que o
`dispatch.py` extrai do header `X-Tenant-Id`, e e repassado como header no salto
para o apps/api. Nenhum `input_schema` tem campo de tenant e nenhum handler le
um; um modelo que alucine {"tenant_id": "<outro>"} nao muda nada.
"""

import json
from datetime import UTC, datetime, timedelta
from typing import Any

import httpx

from ai.mcp_servers.dispatch import ServerTool, ToolExecutionError

# Janela default: as ultimas 4 semanas fechadas. Semiaberta em meia-noite UTC —
# a mesma convencao da ingestao (o dia em curso ainda esta incompleto na
# plataforma de origem) e da tela /dados.
DEFAULT_WINDOW_DAYS = 28
# Teto de janela. Existe para o agente nao pedir "desde sempre" em bucket
# diario e voltar com milhares de pontos que ele nao vai ler.
MAX_WINDOW_DAYS = 370
# Corte do texto de erro do apps/api (e servico nosso, mas cap e higiene barata).
MAX_ERROR_CHARS = 400

# Campos que `list_campaigns` aceita alem de metric/limit/order — o resto do
# schema dela. Ver o comentario no handler.
_CAMPAIGN_ARGS = ("from", "to", "source", "account_id", "project_id")


def _today_utc() -> datetime:
    now = datetime.now(UTC)
    return datetime(now.year, now.month, now.day, tzinfo=UTC)


def _parse_instant(raw: Any, field: str) -> datetime:
    if not isinstance(raw, str) or not raw.strip():
        raise ToolExecutionError(f"'{field}' deve ser uma data ISO (ex.: '2026-06-01')")
    try:
        parsed = datetime.fromisoformat(raw.strip().replace("Z", "+00:00"))
    except ValueError as error:
        raise ToolExecutionError(
            f"'{field}' nao e uma data ISO valida: {raw!r} "
            "(use '2026-06-01' ou '2026-06-01T00:00:00Z')"
        ) from error
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=UTC)


def _window(arguments: dict) -> tuple[str, str]:
    """Janela da consulta, validada ANTES de gastar uma ida ao apps/api."""
    to_dt = _parse_instant(arguments["to"], "to") if arguments.get("to") else _today_utc()
    from_dt = (
        _parse_instant(arguments["from"], "from")
        if arguments.get("from")
        else to_dt - timedelta(days=DEFAULT_WINDOW_DAYS)
    )
    if from_dt >= to_dt:
        raise ToolExecutionError("periodo invalido: 'from' precisa ser anterior a 'to'")
    if (to_dt - from_dt).days > MAX_WINDOW_DAYS:
        raise ToolExecutionError(
            f"janela longa demais (maximo {MAX_WINDOW_DAYS} dias) — "
            "peca um periodo menor ou use bucket 'month'"
        )
    return from_dt.isoformat(), to_dt.isoformat()


def _optional_str(arguments: dict, key: str) -> str | None:
    value = arguments.get(key)
    return value if isinstance(value, str) and value.strip() else None


def _filters(arguments: dict) -> dict[str, str]:
    raw = arguments.get("filters")
    if raw is None:
        return {}
    if not isinstance(raw, dict):
        raise ToolExecutionError('\'filters\' deve ser um objeto, ex.: {"level": "account"}')
    filters: dict[str, str] = {}
    for key, value in raw.items():
        if not isinstance(value, str) or not value.strip():
            raise ToolExecutionError(f"valor de filtro vazio ou nao textual em '{key}'")
        filters[str(key)] = value
    return filters


def _query_body(arguments: dict, *, extra_filters: dict[str, str] | None = None) -> dict[str, Any]:
    """Corpo comum das consultas. `metric` e obrigatorio em todas."""
    metric = _optional_str(arguments, "metric")
    if not metric:
        raise ToolExecutionError(
            "parametro 'metric' e obrigatorio — use get_metric_definition para ver os ids"
        )
    from_iso, to_iso = _window(arguments)
    filters = {**_filters(arguments), **(extra_filters or {})}

    body: dict[str, Any] = {"metric": metric, "from": from_iso, "to": to_iso}
    for key, argument in (("source", "source"), ("accountId", "account_id")):
        value = _optional_str(arguments, argument)
        if value:
            body[key] = value
    project_id = _optional_str(arguments, "project_id")
    if project_id:
        body["projectId"] = project_id
    granularity = _optional_str(arguments, "granularity")
    if granularity:
        body["granularity"] = granularity
    if filters:
        body["filters"] = filters
    return body


def _client_error_message(response: httpx.Response, fallback: str) -> str:
    """Mensagem de erro do apps/api.

    🔒 A regra de "nunca ecoar corpo cru de erro" (F1-T1/F1-T5) vale para
    PROVEDOR EXTERNO, cujo corpo pode conter credencial. Aqui o outro lado e o
    nosso proprio servico, atras de um salto interno autenticado, e o texto do
    400 e o do `planQuery` ("cpa exige action_type fixado...") — e exatamente o
    que faz o agente corrigir o argumento em vez de desistir. So o campo
    `message` do envelope do Nest e lido, so em 4xx, e com corte de tamanho.
    """
    try:
        body = response.json()
    except ValueError:
        return fallback
    if not isinstance(body, dict):
        return fallback
    message = body.get("message")
    if isinstance(message, list):  # class-validator devolve lista de violacoes
        message = "; ".join(str(item) for item in message)
    if isinstance(message, str) and message.strip():
        return message.strip()[:MAX_ERROR_CHARS]
    return fallback


async def _request(
    http: httpx.AsyncClient,
    base_url: str,
    internal_token: str,
    tenant_id: str,
    method: str,
    path: str,
    body: dict[str, Any] | None = None,
) -> dict:
    try:
        response = await http.request(
            method,
            f"{base_url}{path}",
            headers={"X-Internal-Token": internal_token, "X-Tenant-Id": tenant_id},
            json=body,
        )
    except httpx.HTTPError as error:
        raise ToolExecutionError("falha de rede ao falar com o apps/api") from error

    if response.status_code == 404:
        raise ToolExecutionError(_client_error_message(response, "recurso nao encontrado"))
    if 400 <= response.status_code < 500:
        raise ToolExecutionError(
            _client_error_message(response, f"pedido invalido (HTTP {response.status_code})")
        )
    if response.status_code >= 500:
        # 5xx e falha nossa, nao do pedido: nada de corpo, so o status.
        raise ToolExecutionError(f"apps/api respondeu HTTP {response.status_code}")
    return response.json()


# ------------------------------------------------------------------ projecoes
#
# 🔴 A resposta da tool e uma PROJECAO COMPACTA, nao o JSON da API. Superficie
# de agente e contexto pago: o `timeseries` da F2-T7 carrega `components` e
# `sources` em CADA ponto (o grafico usa), o que em 90 dias vira dezenas de KB
# que o modelo nao le. Os componentes ficam no TOTAL — que e justamente o
# payload do "Explain this metric", o que deixa auditar de onde saiu o numero —
# e o ponto fica so com {ts, value}.


def _metric_head(payload: dict) -> dict:
    metric = payload.get("metric") or {}
    head = {
        "id": metric.get("id"),
        "label": metric.get("label"),
        "unit": metric.get("unit"),
        "formula": metric.get("formula"),
    }
    if metric.get("note"):
        head["note"] = metric["note"]
    return head


def _value(payload: dict) -> dict:
    return {
        "value": payload.get("value"),
        "components": payload.get("components") or {},
        "sources": payload.get("sources") or [],
    }


def _timeseries_view(payload: dict) -> dict:
    return {
        "metric": _metric_head(payload),
        "from": payload.get("from"),
        "to": payload.get("to"),
        "bucket": payload.get("bucket"),
        "total": _value(payload.get("total") or {}),
        "points": [
            {"ts": point.get("ts"), "value": point.get("value")}
            for point in payload.get("points") or []
        ],
        # Os avisos da F2-T7 viajam SEMPRE (moeda somada sem conversao, metrica
        # nao aditiva, projeto sem vinculo). Sao a camada de honestidade do
        # numero — sem eles o agente afirma besteira com confianca.
        "warnings": payload.get("warnings") or [],
    }


def _breakdown_view(payload: dict) -> dict:
    return {
        "metric": _metric_head(payload),
        "dimension": payload.get("dimension"),
        "from": payload.get("from"),
        "to": payload.get("to"),
        # Linhas sao poucas (limit default 20, teto 200), entao aqui os
        # componentes cabem e ajudam: e o que explica um CPA alto de campanha.
        "rows": [{"key": row.get("key"), **_value(row)} for row in payload.get("rows") or []],
        "total": _value(payload.get("total") or {}),
        "warnings": payload.get("warnings") or [],
    }


def _compare_view(payload: dict) -> dict:
    def period(raw: dict) -> dict:
        return {"from": raw.get("from"), "to": raw.get("to"), **_value(raw)}

    return {
        "metric": _metric_head(payload),
        "current": period(payload.get("current") or {}),
        "previous": period(payload.get("previous") or {}),
        "delta": payload.get("delta"),
        # `null` quando a base e zero: nao existe variacao percentual definida
        # (a F2-T7 recusa devolver Infinity de proposito).
        "deltaPercent": payload.get("deltaPercent"),
        "warnings": payload.get("warnings") or [],
    }


def _catalog_view(payload: dict) -> dict:
    return {
        "metrics": [
            {
                "id": metric.get("id"),
                "label": metric.get("label"),
                "unit": metric.get("unit"),
                "kind": metric.get("kind"),
                "available": metric.get("available"),
                "sources": metric.get("sources") or [],
                "requiresDimension": metric.get("requiresDimension") or [],
            }
            for metric in payload.get("metrics") or []
        ]
    }


# ---------------------------------------------------------------------- tools

_TIMESERIES_DESCRIPTION = (
    "Evolucao de UMA metrica no tempo, ja agregada pela definicao oficial (soma, media "
    "ponderada ou ultimo valor — nunca uma conta improvisada). Use para 'como evoluiu o "
    "investimento', 'quando o CTR caiu'. NAO use para comparar dois periodos "
    "(compare_periods) nem para ranquear campanhas (breakdown_by_dimension). Params: "
    "'metric' (obrigatorio, id do catalogo — veja get_metric_definition); 'from'/'to' "
    "(ISO, default os ultimos 28 dias, janela semiaberta em meia-noite UTC, maximo 370 "
    "dias); 'bucket' ('day'|'week'|'month', default 'day'); 'source'; 'account_id'; "
    "'project_id' (escopa ao projeto — sem vinculo devolve vazio, nunca o tenant "
    'inteiro); \'filters\' (objeto de dimensoes fixadas). Ex.: {"metric":"spend",'
    '"bucket":"week","filters":{"level":"account"}}. Somente leitura. Erros: '
    "metrica inexistente; dimensao invalida; falta fixar 'level'/'action_type' — a "
    "mensagem diz qual; corrija o argumento e chame de novo. Leia sempre os 'warnings' "
    "da resposta antes de afirmar algo sobre o numero."
)

_BREAKDOWN_DESCRIPTION = (
    "Ranqueia uma metrica por uma dimensao no periodo (qual campanha gastou mais, qual "
    "termo de busca trouxe mais clique, qual pagina caiu de posicao). Use para 'quem "
    "puxou o numero'. NAO use para evolucao no tempo (get_metric_timeseries). Params: "
    "'metric' e 'dimension' (obrigatorios; as dimensoes validas de cada metrica saem em "
    "'breakdownDimensions' do get_metric_definition — ex.: 'campaign_id', 'ad_group_id', "
    "'query', 'page', 'source', 'account_id'); 'from'/'to'; 'limit' (default 20, teto "
    "200); 'order' ('desc' default; use 'asc' em 'position', a unica metrica em que menor "
    "e melhor); 'source'; 'account_id'; 'project_id'; 'filters'. Ex.: {\"metric\":\"spend\","
    '"dimension":"campaign_id","filters":{"level":"campaign"}}. Somente leitura. '
    "Erros: dimensao que nao existe em todos os componentes da metrica (a mensagem lista "
    "as validas); falta fixar 'level'/'action_type'."
)

_COMPARE_DESCRIPTION = (
    "Compara uma metrica entre dois periodos e devolve a variacao absoluta e percentual. "
    "Use para 'o mes foi melhor que o anterior?', 'o CPL subiu quanto?'. NAO use para ver "
    "a curva (get_metric_timeseries). Params: 'metric' (obrigatorio); 'from'/'to' "
    "(periodo atual); 'previous_from'/'previous_to' (opcionais — SEM eles a janela "
    "anterior e derivada com a MESMA duracao, que e o certo: comparar 30 dias com 28 "
    "inventa uma queda); 'source'; 'account_id'; 'project_id'; 'filters'. Ex.: "
    '{"metric":"cpa","filters":{"level":"campaign","action_type":"lead"}}. '
    "Somente leitura. 'deltaPercent' vem null quando a base e zero — isso e 'nao da para "
    "calcular', nunca 0% nem crescimento infinito. Erros: metrica inexistente; falta "
    "fixar 'level'/'action_type'."
)

_LIST_CAMPAIGNS_DESCRIPTION = (
    "Lista as campanhas COM DADO na nossa serie no periodo, ordenadas pela metrica "
    "(default 'spend'). E o passo de descoberta antes de filtrar por campanha: ja fixa "
    "'level=campaign' e quebra por 'campaign_id', que e a regra que evita somar o mesmo "
    "investimento em varios niveis. Use para 'quais campanhas rodaram', 'as 5 que mais "
    "gastaram'. ⚠️ Devolve so IDs: nome de campanha nao e ingerido de proposito "
    "(renomear forkaria a serie historica). Para nomes, use a tool do Meta "
    "(list_campaigns do server 'meta'), que le a plataforma. NAO use para metrica no "
    "tempo. Params: 'metric' (default 'spend'); 'from'/'to'; 'limit' (default 20, teto "
    "200); 'order'; 'source' ('meta_ads'|'google_ads' — sem ele vem das duas, e cada "
    "linha diz a origem em 'sources'); 'account_id'; 'project_id'. Somente leitura. "
    "Erros: metrica que nao existe no nivel de campanha (a mensagem lista as validas)."
)

_DEFINITION_DESCRIPTION = (
    "O catalogo de metricas e a definicao de UMA metrica: rotulo, unidade, formula, como "
    "agrega, dimensoes que da para filtrar e quebrar, fontes que a alimentam e por que "
    "ela pode estar indisponivel. Consulte SEMPRE antes de pedir um numero que voce nao "
    "conhece. Use para responder 'o que e esse CPA', 'de onde sai esse numero'. Sem "
    "parametro devolve a lista resumida de todas; com 'metric' devolve a definicao "
    "completa daquela. NAO consulta valor nenhum — para numero, use as outras tools. "
    'Ex.: {} ou {"metric":"cpa"}. Somente leitura. Erros: metrica desconhecida. '
    "Pontos que valem ler antes de concluir: metrica 'ratio' (ctr, cpc, cpa) e sempre "
    "derivada de medidas ja agregadas, e 'requiresDimension' lista o que precisa estar "
    "fixado para o numero nao contar a mesma coisa duas vezes."
)


def build_tools(
    *, http: httpx.AsyncClient, api_base_url: str, internal_token: str
) -> tuple[ServerTool, ...]:
    async def call(tenant_id: str, method: str, path: str, body: dict | None = None) -> dict:
        return await _request(http, api_base_url, internal_token, tenant_id, method, path, body)

    async def get_metric_timeseries(tenant_id: str, arguments: dict) -> str:
        body = _query_body(arguments)
        bucket = _optional_str(arguments, "bucket")
        if bucket:
            body["bucket"] = bucket
        payload = await call(tenant_id, "POST", "/internal/metrics/timeseries", body)
        return json.dumps(_timeseries_view(payload), ensure_ascii=False)

    async def breakdown_by_dimension(tenant_id: str, arguments: dict) -> str:
        dimension = _optional_str(arguments, "dimension")
        if not dimension:
            raise ToolExecutionError(
                "parametro 'dimension' e obrigatorio — veja 'breakdownDimensions' "
                "em get_metric_definition"
            )
        payload = await call(
            tenant_id,
            "POST",
            "/internal/metrics/breakdown",
            {**_query_body(arguments), **_ranking(arguments), "dimension": dimension},
        )
        return json.dumps(_breakdown_view(payload), ensure_ascii=False)

    async def compare_periods(tenant_id: str, arguments: dict) -> str:
        body = _query_body(arguments)
        previous_from = arguments.get("previous_from")
        previous_to = arguments.get("previous_to")
        if previous_from or previous_to:
            if not (previous_from and previous_to):
                raise ToolExecutionError(
                    "informe 'previous_from' E 'previous_to', ou nenhum dos dois "
                    "(a janela anterior de mesma duracao e derivada sozinha)"
                )
            start = _parse_instant(previous_from, "previous_from")
            end = _parse_instant(previous_to, "previous_to")
            if start >= end:
                raise ToolExecutionError(
                    "periodo anterior invalido: 'previous_from' precisa ser anterior a "
                    "'previous_to'"
                )
            body["previous"] = {"from": start.isoformat(), "to": end.isoformat()}
        payload = await call(tenant_id, "POST", "/internal/metrics/compare", body)
        return json.dumps(_compare_view(payload), ensure_ascii=False)

    async def list_campaigns(tenant_id: str, arguments: dict) -> str:
        # Preset de breakdown: o nivel e a dimensao sao fixados AQUI para o
        # agente nao precisar saber que campanha exige `level=campaign` fixado
        # (senao a linha da conta entraria na soma e o numero dobraria).
        #
        # So os campos DECLARADOS no schema entram: um `filters` avulso seria
        # honrado sem estar documentado, e uma tool tem que fazer exatamente o
        # que o schema dela diz (filtro livre e o breakdown_by_dimension).
        query = {key: arguments[key] for key in _CAMPAIGN_ARGS if key in arguments}
        query["metric"] = _optional_str(arguments, "metric") or "spend"
        body = {
            **_query_body(query, extra_filters={"level": "campaign"}),
            **_ranking(arguments),
            "dimension": "campaign_id",
        }
        payload = await call(tenant_id, "POST", "/internal/metrics/breakdown", body)
        return json.dumps(_breakdown_view(payload), ensure_ascii=False)

    async def get_metric_definition(tenant_id: str, arguments: dict) -> str:
        metric = _optional_str(arguments, "metric")
        if metric:
            payload = await call(tenant_id, "GET", f"/internal/metrics/catalog/{metric}")
            return json.dumps(payload, ensure_ascii=False)
        payload = await call(tenant_id, "GET", "/internal/metrics/catalog")
        return json.dumps(_catalog_view(payload), ensure_ascii=False)

    return (
        ServerTool(
            name="get_metric_timeseries",
            description=_TIMESERIES_DESCRIPTION,
            input_schema={
                "type": "object",
                "properties": {
                    "metric": {"type": "string", "description": "id da metrica no catalogo"},
                    "from": {"type": "string", "description": "inicio ISO (inclusivo)"},
                    "to": {"type": "string", "description": "fim ISO (exclusivo)"},
                    "bucket": {"type": "string", "enum": ["day", "week", "month"]},
                    "granularity": {"type": "string", "enum": ["day", "hour"]},
                    "source": {"type": "string"},
                    "account_id": {"type": "string"},
                    "project_id": {"type": "string"},
                    "filters": {
                        "type": "object",
                        "additionalProperties": {"type": "string"},
                        "description": 'dimensoes fixadas, ex.: {"level": "account"}',
                    },
                },
                "required": ["metric"],
            },
            read_only=True,
            handler=get_metric_timeseries,
        ),
        ServerTool(
            name="breakdown_by_dimension",
            description=_BREAKDOWN_DESCRIPTION,
            input_schema={
                "type": "object",
                "properties": {
                    "metric": {"type": "string"},
                    "dimension": {"type": "string", "description": "chave da quebra"},
                    "from": {"type": "string"},
                    "to": {"type": "string"},
                    "limit": {"type": "integer", "minimum": 1, "maximum": 200},
                    "order": {"type": "string", "enum": ["asc", "desc"]},
                    "granularity": {"type": "string", "enum": ["day", "hour"]},
                    "source": {"type": "string"},
                    "account_id": {"type": "string"},
                    "project_id": {"type": "string"},
                    "filters": {
                        "type": "object",
                        "additionalProperties": {"type": "string"},
                    },
                },
                "required": ["metric", "dimension"],
            },
            read_only=True,
            handler=breakdown_by_dimension,
        ),
        ServerTool(
            name="compare_periods",
            description=_COMPARE_DESCRIPTION,
            input_schema={
                "type": "object",
                "properties": {
                    "metric": {"type": "string"},
                    "from": {"type": "string"},
                    "to": {"type": "string"},
                    "previous_from": {"type": "string"},
                    "previous_to": {"type": "string"},
                    "granularity": {"type": "string", "enum": ["day", "hour"]},
                    "source": {"type": "string"},
                    "account_id": {"type": "string"},
                    "project_id": {"type": "string"},
                    "filters": {
                        "type": "object",
                        "additionalProperties": {"type": "string"},
                    },
                },
                "required": ["metric"],
            },
            read_only=True,
            handler=compare_periods,
        ),
        ServerTool(
            name="list_campaigns",
            description=_LIST_CAMPAIGNS_DESCRIPTION,
            input_schema={
                "type": "object",
                "properties": {
                    "metric": {"type": "string", "description": "default 'spend'"},
                    "from": {"type": "string"},
                    "to": {"type": "string"},
                    "limit": {"type": "integer", "minimum": 1, "maximum": 200},
                    "order": {"type": "string", "enum": ["asc", "desc"]},
                    "source": {"type": "string", "enum": ["meta_ads", "google_ads"]},
                    "account_id": {"type": "string"},
                    "project_id": {"type": "string"},
                },
            },
            read_only=True,
            handler=list_campaigns,
        ),
        ServerTool(
            name="get_metric_definition",
            description=_DEFINITION_DESCRIPTION,
            input_schema={
                "type": "object",
                "properties": {
                    "metric": {
                        "type": "string",
                        "description": "sem este campo, devolve o catalogo inteiro resumido",
                    }
                },
            },
            read_only=True,
            handler=get_metric_definition,
        ),
    )


def _ranking(arguments: dict) -> dict[str, Any]:
    """`limit`/`order` das tools que ranqueiam. O teto de verdade e do apps/api
    (a F2-T7 fecha em 200); aqui so nao mandamos lixo."""
    ranking: dict[str, Any] = {}
    limit = arguments.get("limit")
    if isinstance(limit, bool) or not isinstance(limit, int):
        if limit is not None:
            raise ToolExecutionError("'limit' deve ser um numero inteiro")
    elif limit < 1:
        raise ToolExecutionError("'limit' deve ser maior que zero")
    else:
        ranking["limit"] = min(limit, 200)
    order = _optional_str(arguments, "order")
    if order:
        if order not in ("asc", "desc"):
            raise ToolExecutionError("'order' deve ser 'asc' ou 'desc'")
        ranking["order"] = order
    return ranking
