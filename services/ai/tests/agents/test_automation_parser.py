"""Parser NL -> spec de automacao (F3-T4).

Como nos testes da F2-T11, o LLM e SCRIPTADO (FakeAdapter): o que se prova aqui e
a MECANICA — a frase vira o input do agente, a saida estruturada volta como spec
ou clarification, e o output invalido de FORMA dispara o parse-retry do executor.
A qualidade real do mapeamento so se verifica com LLM de verdade (VAL-6).
"""

import pytest

from ai.agents.builtin.automation_parser import (
    AutomationParseInput,
    AutomationParseOutput,
    automation_parser_agent,
)
from ai.agents.runtime import run_agent
from tests.agents.fakes import TENANT, finish_result, make_executor

# --------------------------------------------------------------- catalogo falso

CATALOG = [
    {
        "id": "cpa",
        "label": "Custo por acao",
        "description": "custo dividido pelas acoes de conversao",
        "unit": "currency",
        "sources": ["meta_ads", "google_ads"],
        "filter_dimensions": ["level", "action_type"],
        "available": True,
    },
    {
        "id": "spend",
        "label": "Investimento",
        "description": "valor investido",
        "unit": "currency",
        "sources": ["meta_ads", "google_ads"],
        "filter_dimensions": ["level"],
        "available": True,
    },
]


def _input(utterance: str) -> AutomationParseInput:
    return AutomationParseInput(utterance=utterance, catalog=CATALOG)  # type: ignore[arg-type]


async def _run(script):
    executor, _adapter, redis_client = make_executor(script)
    return await run_agent(
        executor=executor,
        agent=automation_parser_agent(),
        input_data=_input("qualquer frase"),
        tenant_id=TENANT,
        redis_client=redis_client,
    )


# ----------------------------------------------------------------------- testes


@pytest.mark.anyio
async def test_frase_tipica_vira_spec() -> None:
    """Frase clara -> kind='spec' com os campos mapeados."""
    spec_out = {
        "kind": "spec",
        "suggested_name": "CPL alto no Meta",
        "spec": {
            "trigger": {"type": "cron", "expression": "0 9 * * *", "timezone": "America/Sao_Paulo"},
            "source": "meta_ads",
            "metric": "cpa",
            "condition": {
                "operator": "gt",
                "threshold": 50.0,
                "filters": {"action_type": "lead"},
            },
            "action": {"type": "notify", "message": "CPL acima do limite"},
            "channels": ["in_app"],
            "scope": {},
        },
    }
    result = await _run([finish_result(spec_out)])

    assert result.status == "completed"
    assert result.output is not None
    out = AutomationParseOutput.model_validate(result.output)
    assert out.kind == "spec"
    assert out.spec is not None
    assert out.spec.metric == "cpa"
    assert out.spec.source == "meta_ads"
    assert out.spec.condition.operator == "gt"
    assert out.spec.condition.threshold == 50.0
    assert out.spec.condition.filters == {"action_type": "lead"}
    assert out.spec.trigger.type == "cron"
    assert out.spec.channels == ["in_app"]
    assert out.suggested_name == "CPL alto no Meta"


@pytest.mark.anyio
async def test_frase_ambigua_pede_esclarecimento() -> None:
    """Sem limiar/metrica clara -> kind='clarification' com a pergunta."""
    result = await _run(
        [
            finish_result(
                {
                    "kind": "clarification",
                    "clarification": "Qual metrica devo monitorar e a partir de qual valor?",
                }
            )
        ]
    )

    assert result.status == "completed"
    out = AutomationParseOutput.model_validate(result.output)
    assert out.kind == "clarification"
    assert out.spec is None
    assert "metrica" in out.clarification.lower()


@pytest.mark.anyio
async def test_output_invalido_dispara_parse_retry() -> None:
    """Saida incoerente (kind='spec' sem spec) e rejeitada pelo model_validator;
    o executor devolve o erro ao agente e ele re-tenta (mecanismo F1-T4)."""
    invalid = {"kind": "spec"}  # falta 'spec' -> ValidationError
    valid = {
        "kind": "spec",
        "spec": {
            "trigger": {"type": "cron", "expression": "0 9 * * *"},
            "source": "meta_ads",
            "metric": "spend",
            "condition": {"operator": "gt", "threshold": 100.0},
            "action": {"type": "notify"},
            "channels": ["in_app"],
            "scope": {},
        },
    }
    result = await _run([finish_result(invalid), finish_result(valid)])

    assert result.status == "completed"
    out = AutomationParseOutput.model_validate(result.output)
    assert out.kind == "spec"
    assert out.spec is not None
    assert out.spec.metric == "spend"
    # duas iteracoes: a invalida (parse-retry) + a valida.
    assert result.usage.iterations == 2


@pytest.mark.anyio
async def test_enum_fechado_invalido_tambem_re_tenta() -> None:
    """operator fora da allowlist (Literal) e forma invalida -> parse-retry."""
    bad_operator = {
        "kind": "spec",
        "spec": {
            "trigger": {"type": "cron", "expression": "0 9 * * *"},
            "source": "meta_ads",
            "metric": "spend",
            "condition": {"operator": "MAIOR", "threshold": 10.0},  # invalido
            "action": {"type": "notify"},
            "channels": ["in_app"],
            "scope": {},
        },
    }
    good = dict(bad_operator)
    good_spec = {**bad_operator["spec"], "condition": {"operator": "gt", "threshold": 10.0}}
    good = {"kind": "spec", "spec": good_spec}

    result = await _run([finish_result(bad_operator), finish_result(good)])
    assert result.status == "completed"
    out = AutomationParseOutput.model_validate(result.output)
    assert out.spec is not None
    assert out.spec.condition.operator == "gt"


def test_parser_e_structured_only_sem_ferramentas() -> None:
    agent = automation_parser_agent()
    assert agent.structured_only is True
    assert agent.tools == ()
    assert agent.mcp_servers == ()
