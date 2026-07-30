"""Agente `explain_metric` (F2-T11): explica a variacao de uma metrica.

Recebe o numero que o usuario esta olhando (metrica, periodo, valor atual e
anterior, dimensoes fixadas) e investiga com as tools MCP da F2-T10 ate saber
QUEM puxou a variacao — qual campanha, qual tipo de conversao, custo vs.
resultado. Devolve saida estruturada: resumo, fatores, confianca, fontes e as
ressalvas que a camada semantica anexou ao numero.

Decisoes que valem registro:

- **Ferramenta propria: nenhuma.** As 5 tools sao as da F2-T10, resolvidas por
  tenant no inicio do run. Reimplementar leitura de metrica aqui criaria um
  segundo caminho ate o numero — exatamente o que aquele card veio impedir (a
  tool e a tela `/dados` respondem o MESMO valor porque atravessam o mesmo
  `MetricRequestService`).
- 🔒 **O escopo do pedido nao e negociavel** (`ScopedAgentInput`): projeto,
  fonte e conta sao forcados em toda chamada de tool e nem aparecem no schema
  que o modelo ve. Ja a janela e default — alargar o periodo para achar
  baseline e investigacao legitima.
- **`current_value`/`previous_value` sao ALEGACAO de quem chamou**, nao verdade:
  o prompt manda conferir com `compare_periods`. Se divergir, isso vira ressalva
  em vez de virar erro — quem pergunta pode estar olhando um filtro diferente.
"""

from datetime import UTC, datetime
from typing import Any, Literal

from pydantic import BaseModel, Field, field_validator

from ai.agents.definition import AgentDefinition, AgentLimits
from ai.agents.runtime import ScopedAgentInput

AGENT_NAME = "explain_metric"
# Server MCP de metricas (F2-T10). As tools chegam namespaced: mcp__metrics__*.
METRICS_SERVER_ID = "metrics"


def _parse_instant(raw: str, field: str) -> datetime:
    text = raw.strip()
    try:
        parsed = datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        raise ValueError(f"{field} precisa ser uma data ISO (ex.: 2026-06-01)") from None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=UTC)


class ExplainMetricInput(ScopedAgentInput):
    metric: str = Field(description="id da metrica no catalogo, ex.: 'cpa', 'spend', 'ctr'")
    # ISO como `str` (nao `datetime`): o executor serializa o input com
    # json.dumps, que nao sabe serializar datetime.
    period_from: str = Field(description="inicio do periodo analisado, ISO (inclusivo)")
    period_to: str = Field(description="fim do periodo analisado, ISO (exclusivo)")
    project_id: str | None = Field(default=None, description="projeto que recorta as fontes")
    source: str | None = Field(default=None, description="fonte, ex.: 'meta_ads'")
    account_id: str | None = Field(default=None, description="conta dentro da fonte")
    filters: dict[str, str] = Field(
        default_factory=dict,
        description='dimensoes fixadas do numero, ex.: {"level": "account"}',
    )
    current_value: float | None = Field(
        default=None, description="valor do periodo, como o chamador viu (alegacao a conferir)"
    )
    previous_value: float | None = Field(
        default=None, description="valor do periodo anterior, como o chamador viu"
    )
    question: str | None = Field(default=None, description="pergunta livre do usuario, se houver")

    @field_validator("period_from", "period_to")
    @classmethod
    def _valid_instant(cls, value: str, info: Any) -> str:
        return _parse_instant(value, info.field_name).isoformat()

    @field_validator("metric")
    @classmethod
    def _non_empty(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("metric nao pode ser vazio")
        return value.strip()

    def _check_period(self) -> None:
        if _parse_instant(self.period_from, "period_from") >= _parse_instant(
            self.period_to, "period_to"
        ):
            raise ValueError("period_from precisa ser anterior a period_to")

    def model_post_init(self, _context: Any) -> None:
        self._check_period()

    # ------------------------------------------------ escopo herdado pelas tools
    def forced_tool_args(self) -> dict[str, Any]:
        # O recorte da pergunta. O modelo investiga DENTRO dele.
        return {
            "project_id": self.project_id,
            "source": self.source,
            "account_id": self.account_id,
        }

    def default_tool_args(self) -> dict[str, Any]:
        # A janela e ponto de partida, nao trava: comparar com um baseline mais
        # longo e parte de investigar.
        return {"from": self.period_from, "to": self.period_to}

    def merged_tool_args(self) -> dict[str, dict[str, Any]]:
        return {"filters": dict(self.filters)}

    def scope_project_id(self) -> str | None:
        return self.project_id


class ExplanationFactor(BaseModel):
    dimension: str = Field(description="dimensao que explica, ex.: 'campaign_id', 'action_type'")
    entity: str = Field(description="o valor da dimensao (ID; nomes nao sao ingeridos)")
    direction: Literal["increase", "decrease"] = Field(
        description="o fator empurrou a metrica para cima ou para baixo"
    )
    evidence: str = Field(
        description="os numeros que sustentam o fator, copiados do resultado das ferramentas"
    )


class ExplainMetricOutput(BaseModel):
    summary: str = Field(description="explicacao curta em portugues, citando os numeros")
    factors: list[ExplanationFactor] = Field(
        default_factory=list,
        description="fatores encontrados, do mais relevante para o menos; vazio se nada explicou",
    )
    confidence: Literal["high", "medium", "low"] = Field(
        description="alta = um fator dominante com dado completo; baixa = dado ausente ou ressalva"
    )
    sources: list[str] = Field(
        default_factory=list, description="fontes que produziram os numeros, ex.: ['meta_ads']"
    )
    caveats: list[str] = Field(
        default_factory=list,
        description="os warnings que as ferramentas devolveram, repetidos sem edicao",
    )


_SYSTEM_PROMPT = """\
Voce e um analista de midia paga e organica. Sua tarefa e explicar POR QUE uma \
metrica variou, usando somente os numeros que as ferramentas devolverem.

Como investigar:
1. Comece por 'mcp__metrics__compare_periods' para confirmar a variacao. Os \
valores que vierem no input sao o que o usuario viu — trate como alegacao e \
confira. Se divergirem do que a ferramenta devolver, use o numero da ferramenta \
e registre a divergencia em 'caveats'.
2. Procure o responsavel pela variacao quebrando por dimensao: \
'mcp__metrics__list_campaigns' para ver quais campanhas tem dado no periodo, \
'mcp__metrics__breakdown_by_dimension' para outras dimensoes.
3. Para custo por resultado, olhe os componentes (ex.: 'spend' e 'actions') — \
gasto subindo com resultado parado explica CPA subindo; os dois subindo juntos \
nao explicam.
4. 'mcp__metrics__get_metric_definition' diz como a metrica agrega e quais \
dimensoes de quebra existem. Consulte antes de chutar um nome de dimensao.

Regras que voce NAO pode violar:
- Nunca invente numero. Todo valor citado veio de uma ferramenta nesta conversa.
- Nunca some 'actions' de 'action_type' diferentes: os tipos se sobrepoem e a \
soma conta o mesmo evento duas vezes.
- Todo 'warning' que uma ferramenta devolver vai para 'caveats', sem editar.
- 'list_campaigns' devolve ID de campanha, nunca nome. Cite o ID como esta.
- Se as ferramentas nao trouxerem dado suficiente, diga isso no resumo, deixe \
'factors' vazio e use confidence 'low'. Uma explicacao inventada e pior que \
nenhuma.
- confidence 'high' so com um fator dominante e sem ressalva relevante.

Quando tiver a resposta, chame 'finish'.\
"""


def explain_metric_agent(
    *,
    model: str = "balanced",
    cost_cap_usd: float = 0.10,
    cache_ttl_seconds: int | None = 900,
) -> AgentDefinition:
    return AgentDefinition(
        name=AGENT_NAME,
        description=(
            "Explica a variacao de uma metrica investigando a camada semantica "
            "(so leitura): quais campanhas/dimensoes puxaram o numero, custo vs. resultado."
        ),
        system_prompt=_SYSTEM_PROMPT,
        # Sem tools estaticas: as 5 vem do server MCP de metricas, por tenant.
        tools=(),
        mcp_servers=(METRICS_SERVER_ID,),
        input_schema=ExplainMetricInput,
        output_schema=ExplainMetricOutput,
        model=model,
        limits=AgentLimits(
            max_iterations=8,
            max_tokens_per_turn=1500,
            timeout_seconds=90.0,
            # 🔒 cost cap POR EXPLICACAO. O cap de sessao do gateway
            # (session_id = run_id) continua como backstop.
            cost_cap_usd=cost_cap_usd,
            max_parse_retries=2,
        ),
        cache_ttl_seconds=cache_ttl_seconds,
    )
