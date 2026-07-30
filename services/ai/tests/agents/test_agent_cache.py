"""Cache de run de agente (F2-T11): evita recomputar, e nunca cruza tenant.

🔒 Este cache vive FORA do RLS (como o de painel da F2-T8) — o isolamento e
inteiramente o formato da chave, entao ele tem teste proprio.
"""

import fakeredis.aioredis
import pytest

from ai.agents.cache import run_cache_key
from ai.agents.runtime import run_agent
from tests.agents.fakes import SampleInput, finish_result, make_executor, make_test_agent

pytestmark = pytest.mark.anyio

TENANT_A = "tenant-a"
TENANT_B = "tenant-b"


def _agent(**kwargs):
    return make_test_agent(cache_ttl_seconds=900, **kwargs)


async def test_second_identical_run_comes_from_cache_without_calling_the_model() -> None:
    executor, adapter, _ = make_executor(
        [finish_result({"result": "primeira resposta"}), finish_result({"result": "segunda"})]
    )
    redis_client = fakeredis.aioredis.FakeRedis(decode_responses=True)
    agent = _agent()
    payload = SampleInput(query="por que o cpa subiu?")

    first = await run_agent(
        executor=executor,
        agent=agent,
        input_data=payload,
        tenant_id=TENANT_A,
        redis_client=redis_client,
    )
    second = await run_agent(
        executor=executor,
        agent=agent,
        input_data=payload,
        tenant_id=TENANT_A,
        redis_client=redis_client,
    )

    assert first.cached is False
    assert second.cached is True
    assert second.output == first.output == {"result": "primeira resposta"}
    # run_id preservado: o rastro no Langfuse continua sendo o do run que gerou.
    assert second.run_id == first.run_id
    assert len(adapter.params_history) == 1  # o modelo so foi chamado uma vez


async def test_a_different_question_is_not_a_cache_hit() -> None:
    executor, adapter, _ = make_executor(
        [finish_result({"result": "a"}), finish_result({"result": "b"})]
    )
    redis_client = fakeredis.aioredis.FakeRedis(decode_responses=True)
    agent = _agent()
    for query in ("por que o cpa subiu?", "por que o cpc subiu?"):
        await run_agent(
            executor=executor,
            agent=agent,
            input_data=SampleInput(query=query),
            tenant_id=TENANT_A,
            redis_client=redis_client,
        )
    assert len(adapter.params_history) == 2


async def test_failed_run_is_never_cached() -> None:
    # script curto demais => o agente estoura max_iterations e falha
    from ai.agents.definition import AgentLimits

    executor, adapter, _ = make_executor(
        [
            finish_result({"campo": "invalido"}),
            finish_result({"campo": "invalido"}),
            finish_result({"result": "agora vai"}),
        ]
    )
    redis_client = fakeredis.aioredis.FakeRedis(decode_responses=True)
    agent = _agent(limits=AgentLimits(max_iterations=1))
    payload = SampleInput(query="qualquer")

    first = await run_agent(
        executor=executor,
        agent=agent,
        input_data=payload,
        tenant_id=TENANT_A,
        redis_client=redis_client,
    )
    assert first.status == "failed"
    assert await redis_client.keys("ai:agent:cache:*") == []

    second = await run_agent(
        executor=executor,
        agent=agent,
        input_data=payload,
        tenant_id=TENANT_A,
        redis_client=redis_client,
    )
    # sem cache de falha: a segunda chamada tenta de novo (e o modelo e chamado)
    assert second.cached is False
    assert len(adapter.params_history) == 2


async def test_changing_the_prompt_invalidates_the_cache_on_its_own() -> None:
    payload = SampleInput(query="mesma pergunta")
    key_before = run_cache_key(
        tenant_id=TENANT_A, agent=_agent(), input_data=payload.model_dump(mode="json")
    )
    key_after = run_cache_key(
        tenant_id=TENANT_A,
        agent=_agent(system_prompt="outro prompt"),
        input_data=payload.model_dump(mode="json"),
    )
    assert key_before != key_after


async def test_two_tenants_with_byte_identical_input_never_share_the_entry() -> None:
    executor, adapter, _ = make_executor(
        [finish_result({"result": "resposta do A"}), finish_result({"result": "resposta do B"})]
    )
    # MESMO Redis (como em producao) e MESMO input: so a chave separa.
    redis_client = fakeredis.aioredis.FakeRedis(decode_responses=True)
    agent = _agent()
    payload = SampleInput(query="por que o cpa subiu?")

    from_a = await run_agent(
        executor=executor,
        agent=agent,
        input_data=payload,
        tenant_id=TENANT_A,
        redis_client=redis_client,
    )
    from_b = await run_agent(
        executor=executor,
        agent=agent,
        input_data=payload,
        tenant_id=TENANT_B,
        redis_client=redis_client,
    )

    assert from_a.output == {"result": "resposta do A"}
    assert from_b.output == {"result": "resposta do B"}
    assert from_b.cached is False
    assert len(adapter.params_history) == 2
    keys = sorted(await redis_client.keys("ai:agent:cache:*"))
    assert len(keys) == 2
    assert any(TENANT_A in k for k in keys) and any(TENANT_B in k for k in keys)


async def test_cache_is_off_by_default() -> None:
    executor, adapter, _ = make_executor(
        [finish_result({"result": "a"}), finish_result({"result": "b"})]
    )
    redis_client = fakeredis.aioredis.FakeRedis(decode_responses=True)
    agent = make_test_agent()  # sem cache_ttl_seconds
    for _ in range(2):
        await run_agent(
            executor=executor,
            agent=agent,
            input_data=SampleInput(query="q"),
            tenant_id=TENANT_A,
            redis_client=redis_client,
        )
    assert len(adapter.params_history) == 2
    assert await redis_client.keys("ai:agent:cache:*") == []
