"""Cost caps (sessao + tenant/mes) e contabilizacao de tokens/custo (🔒 F1-T1).

Semantica fail-closed com pre-check + pos-charge:
- ANTES da chamada: se o acumulado ja atingiu o cap → CostCapExceededError
  (vira 429 cost_cap_exceeded no router). Nenhum token e comprado.
- DEPOIS da chamada (ou fim do stream): incrementa contadores com o custo
  real. Uma request em voo pode ultrapassar o cap uma unica vez (overshoot
  maximo = o custo dela propria) — trade-off padrao de gateway, documentado;
  a proxima request ja e barrada.

Contadores em HASH no Redis, custo em micro-USD inteiro (HINCRBY atomico, sem
float). Cap por tenant sobrescrevivel via `ai:cap:tenant:{id}` (micro-USD).
Cada charge tambem publica `ai.usage.recorded` no stream de eventos, no mesmo
envelope de packages/shared (XADD events:{topic} * envelope <json>).
"""

import json
import logging
from dataclasses import dataclass
from datetime import UTC, datetime
from uuid import uuid4

import redis.asyncio as redis

from ai.config import Settings
from ai.gateway.pricing import micro_to_usd

logger = logging.getLogger(__name__)

USAGE_EVENT_TOPIC = "ai.usage"
USAGE_EVENT_TYPE = "ai.usage.recorded"
_SESSION_TTL_SECONDS = 60 * 60 * 24  # janela da sessao (renovada a cada charge)

_F_PROMPT = "prompt_tokens"
_F_COMPLETION = "completion_tokens"
_F_COST = "cost_micro_usd"
_F_REQUESTS = "requests"


class CostCapExceededError(Exception):
    def __init__(self, scope: str, cap_micro_usd: int, used_micro_usd: int) -> None:
        self.scope = scope
        self.cap_micro_usd = cap_micro_usd
        self.used_micro_usd = used_micro_usd
        super().__init__(
            f"cost cap de {scope} atingido: usado US$ {micro_to_usd(used_micro_usd):.4f} "
            f"de US$ {micro_to_usd(cap_micro_usd):.2f}"
        )


def current_month() -> str:
    return datetime.now(UTC).strftime("%Y-%m")


def _tenant_key(tenant_id: str, month: str) -> str:
    return f"ai:usage:{tenant_id}:{month}"


def _project_key(tenant_id: str, project_id: str, month: str) -> str:
    return f"ai:usage:{tenant_id}:project:{project_id}:{month}"


def _session_key(session_id: str) -> str:
    return f"ai:usage:session:{session_id}"


def _tenant_cap_override_key(tenant_id: str) -> str:
    return f"ai:cap:tenant:{tenant_id}"


@dataclass(frozen=True)
class UsageTotals:
    prompt_tokens: int
    completion_tokens: int
    cost_micro_usd: int
    requests: int

    def as_dict(self) -> dict:
        return {
            "prompt_tokens": self.prompt_tokens,
            "completion_tokens": self.completion_tokens,
            "cost_usd": micro_to_usd(self.cost_micro_usd),
            "requests": self.requests,
        }


def _totals(raw: dict) -> UsageTotals:
    return UsageTotals(
        prompt_tokens=int(raw.get(_F_PROMPT, 0)),
        completion_tokens=int(raw.get(_F_COMPLETION, 0)),
        cost_micro_usd=int(raw.get(_F_COST, 0)),
        requests=int(raw.get(_F_REQUESTS, 0)),
    )


class CostTracker:
    def __init__(self, client: redis.Redis, settings: Settings) -> None:
        self._redis = client
        self._settings = settings

    async def _tenant_cap_micro(self, tenant_id: str) -> int:
        override = await self._redis.get(_tenant_cap_override_key(tenant_id))
        if override is not None:
            return int(override)
        return self._settings.tenant_monthly_cap_micro_usd

    async def check_caps(self, tenant_id: str, session_id: str | None) -> None:
        """Fail-closed: barra a request ANTES de comprar tokens."""
        tenant_cap = await self._tenant_cap_micro(tenant_id)
        tenant_used = int(
            await self._redis.hget(_tenant_key(tenant_id, current_month()), _F_COST) or 0
        )
        if tenant_used >= tenant_cap:
            raise CostCapExceededError("tenant", tenant_cap, tenant_used)

        if session_id:
            session_cap = self._settings.session_cap_micro_usd
            session_used = int(await self._redis.hget(_session_key(session_id), _F_COST) or 0)
            if session_used >= session_cap:
                raise CostCapExceededError("session", session_cap, session_used)

    async def charge(
        self,
        *,
        tenant_id: str,
        project_id: str | None,
        session_id: str | None,
        model: str,
        provider: str,
        prompt_tokens: int,
        completion_tokens: int,
        cost_micro: int,
        usage_estimated: bool,
    ) -> None:
        month = current_month()
        keys = [_tenant_key(tenant_id, month)]
        if project_id:
            keys.append(_project_key(tenant_id, project_id, month))
        if session_id:
            keys.append(_session_key(session_id))

        pipe = self._redis.pipeline(transaction=False)
        for key in keys:
            pipe.hincrby(key, _F_PROMPT, prompt_tokens)
            pipe.hincrby(key, _F_COMPLETION, completion_tokens)
            pipe.hincrby(key, _F_COST, cost_micro)
            pipe.hincrby(key, _F_REQUESTS, 1)
        if session_id:
            pipe.expire(_session_key(session_id), _SESSION_TTL_SECONDS)
        await pipe.execute()

        await self._publish_usage_event(
            tenant_id=tenant_id,
            project_id=project_id,
            session_id=session_id,
            model=model,
            provider=provider,
            prompt_tokens=prompt_tokens,
            completion_tokens=completion_tokens,
            cost_micro=cost_micro,
            usage_estimated=usage_estimated,
        )

    async def _publish_usage_event(self, *, tenant_id: str, **payload_fields) -> None:
        # Mesmo envelope/encoding do bus TS (packages/shared +
        # redis-streams.bus.ts): campo unico 'envelope' com o JSON inteiro.
        envelope = {
            "eventId": str(uuid4()),
            "tenantId": tenant_id,
            "type": USAGE_EVENT_TYPE,
            "payload": {
                "projectId": payload_fields["project_id"],
                "sessionId": payload_fields["session_id"],
                "model": payload_fields["model"],
                "provider": payload_fields["provider"],
                "promptTokens": payload_fields["prompt_tokens"],
                "completionTokens": payload_fields["completion_tokens"],
                "costUsd": micro_to_usd(payload_fields["cost_micro"]),
                "usageEstimated": payload_fields["usage_estimated"],
            },
            "occurredAt": datetime.now(UTC).isoformat(),
        }
        try:
            await self._redis.xadd(
                f"events:{USAGE_EVENT_TOPIC}", {"envelope": json.dumps(envelope)}
            )
        except Exception:
            # Contabilizacao (enforcement) ja esta gravada; o evento e
            # notificacao downstream — falha vira log, nao erro da request.
            logger.exception("falha ao publicar evento de uso no stream")

    async def get_usage(
        self,
        tenant_id: str,
        month: str | None = None,
        project_id: str | None = None,
        session_id: str | None = None,
    ) -> dict:
        month = month or current_month()
        result: dict = {"tenantId": tenant_id, "month": month}
        result["tenant"] = _totals(
            await self._redis.hgetall(_tenant_key(tenant_id, month))
        ).as_dict()
        if project_id:
            result["project"] = _totals(
                await self._redis.hgetall(_project_key(tenant_id, project_id, month))
            ).as_dict()
        if session_id:
            result["session"] = _totals(
                await self._redis.hgetall(_session_key(session_id))
            ).as_dict()
        return result
