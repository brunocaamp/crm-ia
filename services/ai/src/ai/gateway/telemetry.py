"""Telemetria do gateway: spans OTel (gen_ai.*) sempre; Langfuse opcional.

Langfuse segue o contrato da F0-T6: client construido LAZY e somente se as
chaves estiverem no ambiente — nunca no boot, nunca quebra request (todo uso
embrulhado em try/except). Sem chaves = no-op silencioso.
"""

import logging
import os
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass

from opentelemetry import trace
from opentelemetry.trace import Span

from ai.gateway.pricing import micro_to_usd

logger = logging.getLogger(__name__)
_tracer = trace.get_tracer("ai.gateway")

# None = ainda nao tentado; False = tentado e indisponivel (nao re-tenta).
_langfuse_client: object | None | bool = None


def _get_langfuse() -> object | None:
    global _langfuse_client
    if _langfuse_client is None:
        if os.environ.get("LANGFUSE_PUBLIC_KEY") and os.environ.get("LANGFUSE_SECRET_KEY"):
            try:
                from langfuse import Langfuse

                _langfuse_client = Langfuse()
            except Exception:
                logger.exception("Langfuse configurado mas indisponivel — seguindo sem ele")
                _langfuse_client = False
        else:
            _langfuse_client = False
    return _langfuse_client if _langfuse_client is not False else None


@dataclass
class CompletionObservation:
    span: Span

    def record_usage(
        self, *, prompt_tokens: int, completion_tokens: int, cost_micro: int, finish_reason: str
    ) -> None:
        self.span.set_attribute("gen_ai.usage.input_tokens", prompt_tokens)
        self.span.set_attribute("gen_ai.usage.output_tokens", completion_tokens)
        self.span.set_attribute("gen_ai.usage.cost_usd", micro_to_usd(cost_micro))
        self.span.set_attribute("gen_ai.response.finish_reasons", [finish_reason])


@contextmanager
def observe_completion(
    *, provider: str, model: str, tenant_id: str, streaming: bool
) -> Iterator[CompletionObservation]:
    with _tracer.start_as_current_span("ai.chat_completion") as span:
        span.set_attribute("gen_ai.system", provider)
        span.set_attribute("gen_ai.request.model", model)
        span.set_attribute("tenant.id", tenant_id)
        span.set_attribute("ai.gateway.streaming", streaming)
        yield CompletionObservation(span=span)


def record_langfuse_generation(
    *,
    provider: str,
    model: str,
    tenant_id: str,
    project_id: str | None,
    session_id: str | None,
    prompt_tokens: int,
    completion_tokens: int,
    cost_micro: int,
) -> None:
    """Registro retrospectivo no Langfuse (duracao nao-fiel — limitacao v1
    documentada; conteudo/usage/custo corretos). Nunca propaga erro."""
    client = _get_langfuse()
    if client is None:
        return
    try:
        with client.start_as_current_observation(  # type: ignore[attr-defined]
            name="ai.chat_completion",
            as_type="generation",
            model=model,
            metadata={
                "provider": provider,
                "tenantId": tenant_id,
                "projectId": project_id,
                "sessionId": session_id,
            },
        ) as generation:
            generation.update(
                usage_details={"input": prompt_tokens, "output": completion_tokens},
                cost_details={"total": micro_to_usd(cost_micro)},
            )
    except Exception:
        logger.exception("falha ao registrar generation no Langfuse (ignorada)")
