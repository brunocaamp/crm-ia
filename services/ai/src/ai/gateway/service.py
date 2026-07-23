"""Orquestracao do gateway: caps → roteamento → breaker → adapter → charge.

Fluxo por request:
1. check_caps (fail-closed — barra antes de comprar tokens);
2. resolve_candidates (tier/explicito/registry, override por tenant);
3. para cada candidato: sem adapter (sem chave) pula; breaker aberto pula;
   erro retryable registra falha e tenta o proximo; sucesso registra no
   breaker, cobra o custo e responde.
Streaming: o provedor e escolhido puxando o PRIMEIRO evento do stream (erro
na abertura ainda cai em fallback); depois que o stream comecou nao ha mais
troca de provedor (trade-off documentado).
"""

import logging
import time
from collections.abc import AsyncIterator
from dataclasses import dataclass
from uuid import uuid4

from ai.config import Settings
from ai.gateway.adapters.anthropic_ import AnthropicAdapter
from ai.gateway.adapters.base import (
    ChatParams,
    ProviderAdapter,
    ProviderError,
    StreamEnd,
    SupportsEmbedding,
    TextDelta,
)
from ai.gateway.adapters.openai_compat import OpenAICompatAdapter
from ai.gateway.breaker import CircuitBreaker
from ai.gateway.costs import CostTracker
from ai.gateway.pricing import cost_micro_usd, micro_to_usd
from ai.gateway.routing import ModelSpec, resolve_candidates, resolve_embedding
from ai.gateway.schemas import (
    ChatCompletion,
    ChatCompletionChunk,
    ChatCompletionRequest,
    ChatMessage,
    Choice,
    ChunkChoice,
    ChunkDelta,
    EmbeddingData,
    EmbeddingRequest,
    EmbeddingResponse,
    EmbeddingUsage,
    Usage,
)
from ai.gateway.telemetry import observe_completion, record_langfuse_generation

logger = logging.getLogger(__name__)

# Provedores OpenAI-compat que aceitam stream_options={"include_usage": true}.
_INCLUDE_USAGE_PROVIDERS = frozenset({"openai", "deepseek", "openrouter"})


@dataclass(frozen=True)
class RequestContext:
    tenant_id: str
    project_id: str | None
    session_id: str | None


class NoProviderAvailableError(Exception):
    """Nenhum candidato tem chave configurada (503)."""


class AllProvidersFailedError(Exception):
    """Havia candidatos, todos falharam (502). `reasons` sao os details JA
    sanitizados dos ProviderError (nunca corpo cru de provedor)."""

    def __init__(self, reasons: list[str]) -> None:
        self.reasons = reasons
        super().__init__("; ".join(reasons) or "todos os provedores falharam")


def build_adapters(settings: Settings) -> dict[str, ProviderAdapter]:
    adapters: dict[str, ProviderAdapter] = {}
    for name, provider in settings.providers.items():
        if not provider.available or provider.api_key is None:
            continue
        if name == "anthropic":
            adapters[name] = AnthropicAdapter(api_key=provider.api_key, base_url=provider.base_url)
        else:
            adapters[name] = OpenAICompatAdapter(
                name,
                provider.api_key,
                provider.base_url,
                include_usage_option=name in _INCLUDE_USAGE_PROVIDERS,
            )
    return adapters


def _params(request: ChatCompletionRequest) -> ChatParams:
    return ChatParams(
        messages=request.messages,
        max_tokens=request.max_tokens,
        temperature=request.temperature,
        top_p=request.top_p,
        stop=request.stop,
        tools=request.tools,
        tool_choice=request.tool_choice,
    )


def _completion_id() -> str:
    return f"chatcmpl-{uuid4().hex}"


class GatewayService:
    def __init__(
        self,
        adapters: dict[str, ProviderAdapter],
        breaker: CircuitBreaker,
        costs: CostTracker,
        settings: Settings,
    ) -> None:
        self._adapters = adapters
        self._breaker = breaker
        self._costs = costs
        self._settings = settings

    @property
    def available_providers(self) -> frozenset[str]:
        return frozenset(self._adapters)

    async def _charge(self, ctx: RequestContext, spec: ModelSpec, end: StreamEnd) -> int:
        cost_micro = cost_micro_usd(spec.model, end.prompt_tokens, end.completion_tokens)
        await self._costs.charge(
            tenant_id=ctx.tenant_id,
            project_id=ctx.project_id,
            session_id=ctx.session_id,
            model=spec.model,
            provider=spec.provider,
            prompt_tokens=end.prompt_tokens,
            completion_tokens=end.completion_tokens,
            cost_micro=cost_micro,
            usage_estimated=end.usage_estimated,
        )
        record_langfuse_generation(
            provider=spec.provider,
            model=spec.model,
            tenant_id=ctx.tenant_id,
            project_id=ctx.project_id,
            session_id=ctx.session_id,
            prompt_tokens=end.prompt_tokens,
            completion_tokens=end.completion_tokens,
            cost_micro=cost_micro,
        )
        return cost_micro

    def _viable_candidates(
        self, request: ChatCompletionRequest, ctx: RequestContext
    ) -> list[ModelSpec]:
        return resolve_candidates(request.model, ctx.tenant_id, self._settings)

    async def complete(self, request: ChatCompletionRequest, ctx: RequestContext) -> ChatCompletion:
        await self._costs.check_caps(ctx.tenant_id, ctx.session_id)
        params = _params(request)
        reasons: list[str] = []
        had_adapter = False

        for spec in self._viable_candidates(request, ctx):
            adapter = self._adapters.get(spec.provider)
            if adapter is None:
                reasons.append(f"{spec.provider}: sem chave configurada")
                continue
            had_adapter = True
            if await self._breaker.is_open(spec.provider):
                reasons.append(f"{spec.provider}: circuito aberto")
                continue

            with observe_completion(
                provider=spec.provider,
                model=spec.model,
                tenant_id=ctx.tenant_id,
                streaming=False,
            ) as observation:
                try:
                    result = await adapter.complete(spec.remote_model, params)
                except ProviderError as error:
                    await self._breaker.record_failure(spec.provider)
                    reasons.append(f"{spec.provider}: {error.detail}")
                    logger.warning(
                        "provedor falhou — tentando fallback",
                        extra={"provider": spec.provider, "retryable": error.retryable},
                    )
                    if not error.retryable:
                        raise
                    continue

                await self._breaker.record_success(spec.provider)
                end = StreamEnd(
                    finish_reason=result.finish_reason,
                    prompt_tokens=result.prompt_tokens,
                    completion_tokens=result.completion_tokens,
                    usage_estimated=result.usage_estimated,
                )
                cost_micro = await self._charge(ctx, spec, end)
                observation.record_usage(
                    prompt_tokens=result.prompt_tokens,
                    completion_tokens=result.completion_tokens,
                    cost_micro=cost_micro,
                    finish_reason=result.finish_reason,
                )
                tool_calls = list(result.tool_calls) if result.tool_calls else None
                # Assistant que so chama tools nao carrega texto (content=None).
                content = result.text or None if tool_calls else result.text
                return ChatCompletion(
                    id=_completion_id(),
                    created=int(time.time()),
                    model=spec.model,
                    provider=spec.provider,
                    choices=[
                        Choice(
                            message=ChatMessage(
                                role="assistant", content=content, tool_calls=tool_calls
                            ),
                            finish_reason=result.finish_reason,
                        )
                    ],
                    usage=Usage(
                        prompt_tokens=result.prompt_tokens,
                        completion_tokens=result.completion_tokens,
                        total_tokens=result.prompt_tokens + result.completion_tokens,
                        cost_usd=micro_to_usd(cost_micro),
                    ),
                )

        if not had_adapter:
            raise NoProviderAvailableError()
        raise AllProvidersFailedError(reasons)

    async def embed(self, request: EmbeddingRequest, ctx: RequestContext) -> EmbeddingResponse:
        # Embeddings so pela OpenAI nativa (sem cadeia/fallback). Passa pelos
        # mesmos cost caps e contabilizacao do chat (cobra so input).
        await self._costs.check_caps(ctx.tenant_id, ctx.session_id)
        spec = resolve_embedding(request.model)
        adapter = self._adapters.get(spec.provider)
        if not isinstance(adapter, SupportsEmbedding):
            raise NoProviderAvailableError()

        inputs = [request.input] if isinstance(request.input, str) else request.input
        try:
            result = await adapter.embed(spec.remote_model, inputs)
        except ProviderError as error:
            raise AllProvidersFailedError([f"{spec.provider}: {error.detail}"]) from None

        cost_micro = cost_micro_usd(spec.model, result.prompt_tokens, 0)
        await self._costs.charge(
            tenant_id=ctx.tenant_id,
            project_id=ctx.project_id,
            session_id=ctx.session_id,
            model=spec.model,
            provider=spec.provider,
            prompt_tokens=result.prompt_tokens,
            completion_tokens=0,
            cost_micro=cost_micro,
            usage_estimated=result.usage_estimated,
        )
        return EmbeddingResponse(
            data=[
                EmbeddingData(index=i, embedding=vector)
                for i, vector in enumerate(result.embeddings)
            ],
            model=spec.model,
            provider=spec.provider,
            usage=EmbeddingUsage(
                prompt_tokens=result.prompt_tokens,
                total_tokens=result.prompt_tokens,
                cost_usd=micro_to_usd(cost_micro),
            ),
        )

    async def open_stream(
        self, request: ChatCompletionRequest, ctx: RequestContext
    ) -> tuple[ModelSpec, TextDelta | StreamEnd, AsyncIterator[TextDelta | StreamEnd]]:
        """Escolhe o provedor abrindo o stream e puxando o 1o evento — erro na
        abertura ainda permite fallback (e reporta status HTTP correto antes
        do SSE comecar)."""
        await self._costs.check_caps(ctx.tenant_id, ctx.session_id)
        params = _params(request)
        reasons: list[str] = []
        had_adapter = False

        for spec in self._viable_candidates(request, ctx):
            adapter = self._adapters.get(spec.provider)
            if adapter is None:
                reasons.append(f"{spec.provider}: sem chave configurada")
                continue
            had_adapter = True
            if await self._breaker.is_open(spec.provider):
                reasons.append(f"{spec.provider}: circuito aberto")
                continue

            stream = adapter.stream(spec.remote_model, params)
            try:
                first = await anext(stream)
            except StopAsyncIteration:
                await self._breaker.record_failure(spec.provider)
                reasons.append(f"{spec.provider}: stream vazio")
                continue
            except ProviderError as error:
                await self._breaker.record_failure(spec.provider)
                reasons.append(f"{spec.provider}: {error.detail}")
                if not error.retryable:
                    raise
                continue

            await self._breaker.record_success(spec.provider)
            return spec, first, stream

        if not had_adapter:
            raise NoProviderAvailableError()
        raise AllProvidersFailedError(reasons)

    async def render_sse(
        self,
        ctx: RequestContext,
        spec: ModelSpec,
        first: TextDelta | StreamEnd,
        rest: AsyncIterator[TextDelta | StreamEnd],
    ) -> AsyncIterator[str]:
        """Normaliza o stream do adapter para SSE formato OpenAI: chunk de
        role, chunks de conteudo, chunk final com finish_reason, chunk de
        usage (extensao cost_usd) e [DONE]. Cobranca acontece no StreamEnd."""
        completion_id = _completion_id()
        created = int(time.time())

        def chunk(delta: ChunkDelta, finish: str | None = None, usage: Usage | None = None) -> str:
            payload = ChatCompletionChunk(
                id=completion_id,
                created=created,
                model=spec.model,
                provider=spec.provider,
                choices=[ChunkChoice(delta=delta, finish_reason=finish)],  # type: ignore[arg-type]
                usage=usage,
            )
            return f"data: {payload.model_dump_json(exclude_none=True)}\n\n"

        yield chunk(ChunkDelta(role="assistant", content=""))

        async def events() -> AsyncIterator[TextDelta | StreamEnd]:
            yield first
            async for event in rest:
                yield event

        try:
            async for event in events():
                if isinstance(event, TextDelta):
                    if event.text:
                        yield chunk(ChunkDelta(content=event.text))
                    continue
                cost_micro = await self._charge(ctx, spec, event)
                yield chunk(ChunkDelta(), finish=event.finish_reason)
                yield chunk(
                    ChunkDelta(),
                    usage=Usage(
                        prompt_tokens=event.prompt_tokens,
                        completion_tokens=event.completion_tokens,
                        total_tokens=event.prompt_tokens + event.completion_tokens,
                        cost_usd=micro_to_usd(cost_micro),
                    ),
                )
        except ProviderError as error:
            # Stream ja iniciado: sem fallback possivel — anuncia erro
            # sanitizado no proprio SSE e encerra.
            await self._breaker.record_failure(spec.provider)
            yield (
                'data: {"error": {"message": "provedor falhou no meio do stream: '
                f'{error.detail}", "type": "provider_error", "code": "stream_interrupted"}}\n\n'
            )
        yield "data: [DONE]\n\n"
