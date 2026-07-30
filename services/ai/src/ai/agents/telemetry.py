"""Telemetria dos agentes: spans OTel (Jaeger) + Langfuse opcional (F1-T4).

Cada nivel do loop (run → iteration → tool) vira um span. As generations por
chamada LLM ja saem do gateway (`record_langfuse_generation`) e, como o
Langfuse v3 e OTel-based, aninham sob o span ativo do run. Langfuse segue o
mesmo contrato lazy do gateway: sem chaves no ambiente = no-op silencioso.

O span do run tambem carrega o DESFECHO (`record_result`, F2-T11): um trace que
diz que o agente rodou mas nao diz como terminou (guardrail estourado? quanto
custou?) nao serve para depurar nem para auditar custo.
"""

import logging
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from typing import Any

from opentelemetry import trace
from opentelemetry.trace import Span

from ai.gateway.telemetry import _get_langfuse

logger = logging.getLogger(__name__)
_tracer = trace.get_tracer("ai.agents")


@contextmanager
def _observation(
    name: str, *, attributes: dict[str, Any], metadata: dict[str, Any]
) -> Iterator[tuple[Span, Any]]:
    """Abre um span OTel (sempre) e, se o Langfuse estiver configurado, uma
    observation Langfuse aninhada (best-effort — nunca quebra o run)."""
    with _tracer.start_as_current_span(name) as span:
        for key, value in attributes.items():
            span.set_attribute(key, value)
        client = _get_langfuse()
        langfuse_cm = None
        langfuse_obs = None
        if client is not None:
            try:
                langfuse_cm = client.start_as_current_observation(  # type: ignore[attr-defined]
                    name=name, as_type="span", metadata=metadata
                )
                langfuse_obs = langfuse_cm.__enter__()
            except Exception:
                logger.exception("falha ao abrir span Langfuse (ignorada)")
                langfuse_cm = None
        try:
            yield span, langfuse_obs
        finally:
            if langfuse_cm is not None:
                try:
                    langfuse_cm.__exit__(None, None, None)
                except Exception:
                    logger.exception("falha ao fechar span Langfuse (ignorada)")


@contextmanager
def _span(name: str, *, attributes: dict[str, Any], metadata: dict[str, Any]) -> Iterator[Span]:
    with _observation(name, attributes=attributes, metadata=metadata) as (span, _):
        yield span


@dataclass
class AgentRunObservation:
    """Handle do span do run — permite registrar o desfecho antes de fechar."""

    span: Span
    langfuse: Any

    def record_result(
        self,
        *,
        status: str,
        reason: str | None,
        cost_usd: float,
        iterations: int,
        cached: bool = False,
    ) -> None:
        self.span.set_attribute("agent.status", status)
        self.span.set_attribute("agent.cost_usd", cost_usd)
        self.span.set_attribute("agent.iterations", iterations)
        self.span.set_attribute("agent.cached", cached)
        if reason:
            self.span.set_attribute("agent.stop_reason", reason)
        if self.langfuse is None:
            return
        try:
            self.langfuse.update(
                metadata={
                    "status": status,
                    "stopReason": reason,
                    "costUsd": cost_usd,
                    "iterations": iterations,
                    "cached": cached,
                }
            )
        except Exception:
            logger.exception("falha ao atualizar observation Langfuse (ignorada)")


@contextmanager
def observe_agent_run(
    *, agent_name: str, run_id: str, tenant_id: str
) -> Iterator[AgentRunObservation]:
    with _observation(
        "agent.run",
        attributes={"agent.name": agent_name, "agent.run_id": run_id, "tenant.id": tenant_id},
        metadata={"agentName": agent_name, "runId": run_id, "tenantId": tenant_id},
    ) as (span, langfuse):
        yield AgentRunObservation(span=span, langfuse=langfuse)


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
