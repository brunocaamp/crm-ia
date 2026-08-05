"""Agente `automation_parser` (F3-T4): traduz linguagem natural em spec de automacao.

Recebe uma frase ("Monitore o CPL do Meta Ads diariamente e me avise se passar de
R$ 50") e o CATALOGO de metricas validas (montado pelo BFF a partir do registro
da F2-T7 — fonte unica, sem duplicar o registro TS aqui) e devolve UMA de duas
coisas, em saida estruturada:

- `kind="spec"`: os campos da automacao declarativa da F3-T3 (trigger, source,
  metric, condition, action, channels, scope). O modelo mapeia a frase para o
  vocabulario FECHADO (Literal) das allowlists — o que for invalido de FORMA cai
  no `max_parse_retries` do executor (retry in-loop, F1-T4).
- `kind="clarification"`: quando a frase e ambigua ou falta um dado essencial
  (qual metrica? qual limiar? qual fonte?), o agente PERGUNTA em vez de inventar.

Decisoes que valem registro:

- **Ferramenta propria: nenhuma.** Isto e um transform NL->JSON, nao um ReAct.
  O agente e `structured_only` (0 tools, so o `finish` sintetico). Guardrails
  (AgentLimits) seguem em vigor — e sao o que torna o parse seguro e barato.
- 🔒 **Este agente NAO valida semantica nem persiste nada.** A spec que ele
  devolve e ENTRADA NAO-CONFIAVEL: o BFF re-valida com `validateAutomationSpec`
  (F3-T3, a fronteira de seguranca) e so entao renderiza o resumo humano. Nada e
  criado nem ativado aqui — a confirmacao humana acontece depois, na UI.
- **O resumo de confirmacao NAO sai daqui.** Ele e renderizado deterministicamente
  em TS a partir da spec ja validada (padrao do projeto: o texto nunca pode
  divergir do que a spec faz). O agente so preenche a estrutura.
"""

from typing import Literal

from pydantic import BaseModel, Field, model_validator

from ai.agents.definition import AgentDefinition, AgentLimits

AGENT_NAME = "automation_parser"


# ------------------------------------------------------------------ input (BFF)


class CatalogMetric(BaseModel):
    """Uma entrada do catalogo, como o BFF a monta a partir de `listMetrics()`."""

    id: str = Field(description="id canonico da metrica, ex.: 'cpa', 'spend', 'ctr'")
    label: str = Field(description="rotulo legivel, ex.: 'Custo por acao'")
    description: str = Field(description="o que a metrica mede")
    unit: str = Field(description="unidade: 'currency', 'ratio', 'count'...")
    sources: list[str] = Field(description="fontes que emitem a metrica, ex.: ['meta_ads']")
    filter_dimensions: list[str] = Field(
        description="dimensoes que a condicao pode fixar, ex.: ['level', 'action_type']"
    )
    available: bool = Field(description="False = definida mas sem fonte ingerindo ainda")


class AutomationParseInput(BaseModel):
    utterance: str = Field(description="a frase do usuario, em linguagem natural")
    catalog: list[CatalogMetric] = Field(
        description="metricas validas e suas fontes/dimensoes — mapeie SOMENTE para estas"
    )
    default_timezone: str = Field(
        default="America/Sao_Paulo",
        description="fuso a usar no trigger cron quando o usuario nao especificar outro",
    )


# ------------------------------------------------------------------ output spec
#
# Campos snake_case: o BFF (TS) traduz para a forma camelCase que a
# `validateAutomationSpec` da F3-T3 espera (windowDays/eventType/projectId/...).
# Manter o Python idiomatico e deixar o TS como autoridade unica da spec.


class ParsedTrigger(BaseModel):
    type: Literal["cron", "event"] = Field(description="'cron' para agendado, 'event' para gatilho")
    expression: str | None = Field(
        default=None,
        description="cron de 5 campos quando type='cron', ex.: '0 9 * * *' (todo dia 9h)",
    )
    timezone: str | None = Field(default=None, description="fuso do cron; use o default_timezone")
    event_type: Literal["metrics.ingested", "datasource.connection.broken"] | None = Field(
        default=None, description="tipo do evento quando type='event'"
    )


class ParsedCondition(BaseModel):
    operator: Literal["gt", "gte", "lt", "lte", "eq", "neq"] = Field(
        description="'gt' = passar de / acima de; 'lt' = abaixo de; etc."
    )
    threshold: float = Field(description="o limiar numerico (extraia o numero, ex.: 'R$ 50' -> 50)")
    window_days: int | None = Field(
        default=None, description="janela de avaliacao em dias, se o usuario indicar"
    )
    filters: dict[str, str] = Field(
        default_factory=dict,
        description="dimensoes fixadas, ex.: {'action_type': 'lead'} p/ CPL; so chaves do catalogo",
    )


class ParsedAction(BaseModel):
    type: Literal["notify", "create_task", "webhook"] = Field(
        description="'notify' para avisar; 'create_task' cria tarefa; 'webhook' chama URL"
    )
    message: str | None = Field(default=None, description="mensagem do aviso (type='notify')")
    title: str | None = Field(default=None, description="titulo da tarefa (type='create_task')")
    board_id: str | None = Field(default=None, description="UUID do board (type='create_task')")
    url: str | None = Field(default=None, description="URL http(s) do webhook (type='webhook')")


class ParsedScope(BaseModel):
    project_id: str | None = Field(default=None, description="UUID do projeto, se o usuario der")
    account_id: str | None = Field(default=None, description="conta dentro da fonte, se indicada")


class ParsedSpec(BaseModel):
    trigger: ParsedTrigger
    source: str = Field(description="fonte que emite a metrica, ex.: 'meta_ads' (do catalogo)")
    metric: str = Field(description="id da metrica no catalogo, ex.: 'cpa' para CPL")
    condition: ParsedCondition
    action: ParsedAction
    channels: list[Literal["email", "slack", "in_app"]] = Field(
        default_factory=list, description="canais do aviso; default ['in_app'] quando type='notify'"
    )
    scope: ParsedScope = Field(default_factory=ParsedScope)


class AutomationParseOutput(BaseModel):
    kind: Literal["spec", "clarification"] = Field(
        description="'spec' quando conseguiu montar; 'clarification' quando falta/ambiguo"
    )
    spec: ParsedSpec | None = Field(
        default=None, description="a automacao montada (obrigatorio quando kind='spec')"
    )
    suggested_name: str | None = Field(
        default=None, description="nome curto sugerido para a automacao, ex.: 'CPL alto no Meta'"
    )
    clarification: str | None = Field(
        default=None,
        description="a pergunta a fazer ao usuario (obrigatorio quando kind='clarification')",
    )

    @model_validator(mode="after")
    def _coherent(self) -> "AutomationParseOutput":
        if self.kind == "spec" and self.spec is None:
            raise ValueError("kind='spec' exige o campo 'spec' preenchido")
        if self.kind == "clarification" and not (self.clarification and self.clarification.strip()):
            raise ValueError("kind='clarification' exige o campo 'clarification' com a pergunta")
        return self


_SYSTEM_PROMPT = """\
Voce traduz um pedido em linguagem natural para a representacao declarativa de uma \
AUTOMACAO de marketing. Voce NAO executa nada e NAO valida — so preenche a estrutura.

Voce recebe no input a frase do usuario e um CATALOGO de metricas validas (id, \
fontes, dimensoes de filtro). Mapeie SOMENTE para o que esta no catalogo.

Como montar a spec (kind='spec'):
- metric/source: escolha o `id` da metrica e uma das `sources` dela no catalogo. \
Ex.: 'CPL' e 'custo por lead' => metric 'cpa' com condition.filters {'action_type': \
'lead'} (CPL e CPA fixando o tipo de acao 'lead'); 'CPA' sozinho => 'cpa'; \
'investimento'/'gasto' => 'spend'; 'cliques' => 'clicks'; 'CTR' => 'ctr'; \
'alcance' => 'reach'. Nunca use uma metrica que nao esteja no catalogo.
- condition.operator: 'passar de'/'acima de'/'maior que' => 'gt'; 'abaixo de'/'menor \
que' => 'lt'; 'atingir'/'chegar a' => 'gte'; use 'lte'/'eq'/'neq' quando couber.
- condition.threshold: extraia so o numero ('R$ 50' => 50, '2,5%' => 2.5).
- condition.filters: so chaves que aparecem em `filter_dimensions` da metrica escolhida.
- trigger: pedido agendado ('diariamente', 'toda segunda', 'a cada hora') => type \
'cron' com um cron de 5 campos. 'diariamente'/'todo dia' as 9h => '0 9 * * *'; \
'toda segunda as 8h' => '0 8 * * 1'; 'a cada hora' => '0 * * * *'. Sempre use \
default_timezone no campo timezone. Pedido reativo ('quando entrar dado novo') => \
type 'event' com event_type 'metrics.ingested'.
- action: avisar/notificar/alertar => type 'notify'; 'criar tarefa' => 'create_task'; \
'chamar webhook X' => 'webhook' com a url.
- channels: para 'notify', default ['in_app'] se o usuario nao disser o canal; 'por \
email' => ['email']; 'no slack' => ['slack'].
- scope: so preencha project_id/account_id se o usuario der um identificador claro; \
senao deixe vazio (a automacao vale para o workspace inteiro).
- suggested_name: um nome curto e descritivo em portugues.

Quando PERGUNTAR em vez de montar (kind='clarification'):
- A metrica pedida nao existe no catalogo, ou e ambigua entre duas.
- Falta o limiar numerico da condicao, ou a acao pretendida nao esta clara.
- O pedido nao descreve uma automacao (ex.: uma pergunta solta sobre os dados).
Faca UMA pergunta objetiva em portugues, curta, que destrave o mapeamento.

Regras que voce NAO pode violar:
- Nunca invente uma metrica, fonte ou dimensao fora do catalogo. Na duvida, pergunte.
- Nunca ative nem confirme nada — voce so devolve a estrutura ou a pergunta.
- Preencha os campos exatamente no formato pedido e chame 'finish'.\
"""


def automation_parser_agent(
    *,
    model: str = "balanced",
    cost_cap_usd: float = 0.05,
) -> AgentDefinition:
    return AgentDefinition(
        name=AGENT_NAME,
        description=(
            "Traduz um pedido em linguagem natural para a spec declarativa de uma "
            "automacao (F3-T3), ou pede esclarecimento quando ambiguo. So monta a "
            "estrutura: nao valida, nao persiste, nao ativa."
        ),
        system_prompt=_SYSTEM_PROMPT,
        tools=(),  # transform puro: nenhuma ferramenta, so o finish sintetico.
        structured_only=True,
        input_schema=AutomationParseInput,
        output_schema=AutomationParseOutput,
        model=model,
        limits=AgentLimits(
            max_iterations=4,
            max_tokens_per_turn=1200,
            timeout_seconds=45.0,
            cost_cap_usd=cost_cap_usd,
            max_parse_retries=2,
        ),
    )
