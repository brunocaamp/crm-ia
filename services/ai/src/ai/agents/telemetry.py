"""Telemetria dos agentes: spans OTel (Jaeger) + Langfuse opcional (F1-T4).

Cada nivel do loop (run → iteration → tool) vira um span. As generations por
chamada LLM ja saem do gateway (`record_langfuse_generation`) e, como o
Langfuse v3 e OTel-based, aninham sob o span ativo do run. Langfuse segue o
mesmo contrato lazy do gateway: sem chaves no ambiente = no-op silencioso.
"""

import logging
from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any

from opentelemetry import trace
from opentelemetry.trace import Span

from ai.gateway.telemetry import _get_langfuse

logger = logging.getLogger(__name__)
_tracer = trace.get_tracer("ai.agents")


@contextmanager
def _span(name: str, *, attributes: dict[str, Any], metadata: dict[str, Any]) -> Iterator[Span]:
    """Abre um span OTel (sempre) e, se o Langfuse estiver configurado, uma
    observation Langfuse aninhada (best-effort — nunca quebra o run)."""
    with _tracer.start_as_current_span(name) as span:
        for key, value in attributes.items():
            span.set_attribute(key, value)
        client = _get_langfuse()
        langfuse_cm = None
        if client is not None:
            try:
                langfuse_cm = client.start_as_current_observation(  # type: ignore[attr-defined]
                    name=name, as_type="span", metadata=metadata
                )
                langfuse_cm.__enter__()
            except Exception:
                logger.exception("falha ao abrir span Langfuse (ignorada)")
                langfuse_cm = None
        try:
            yield span
        finally:
            if langfuse_cm is not None:
                try:
                    langfuse_cm.__exit__(None, None, None)
                except Exception:
                    logger.exception("falha ao fechar span Langfuse (ignorada)")


def observe_agent_run(*, agent_name: str, run_id: str, tenant_id: str) -> Any:
    return _span(
        "agent.run",
        attributes={"agent.name": agent_name, "agent.run_id": run_id, "tenant.id": tenant_id},
        metadata={"agentName": agent_name, "runId": run_id, "tenantId": tenant_id},
    )


def observe_iteration(index: int) -> Any:
    return _span(
        "agent.iteration",
        attributes={"agent.iteration": index},
        metadata={"iteration": index},
    )


def observe_tool(name: str) -> Any:
    return _span(
        "agent.tool",
        attributes={"agent.tool.name": name},
        metadata={"tool": name},
    )
