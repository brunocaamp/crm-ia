"""Tabela de precos por modelo (USD por 1M tokens) e calculo de custo.

MANTER CONFORME A TABELA VIGENTE DOS PROVEDORES — valores mudam; isto e
configuracao versionada, nao verdade eterna. Modelo fora da tabela usa o
default CONSERVADOR (preco de modelo caro): melhor superestimar custo e
esbarrar no cap do que subestimar e estourar orcamento (fail-safe).
"""

import logging
from dataclasses import dataclass

from ai.config import MICRO_USD

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class ModelPrice:
    input_usd_per_1m: float
    output_usd_per_1m: float


PRICES: dict[str, ModelPrice] = {
    # OpenAI
    "gpt-4o": ModelPrice(2.50, 10.00),
    "gpt-4o-mini": ModelPrice(0.15, 0.60),
    "gpt-4.1": ModelPrice(2.00, 8.00),
    "gpt-4.1-mini": ModelPrice(0.40, 1.60),
    # Anthropic
    "claude-sonnet-4-5": ModelPrice(3.00, 15.00),
    "claude-haiku-4-5": ModelPrice(1.00, 5.00),
    "claude-opus-4-1": ModelPrice(15.00, 75.00),
    # Google
    "gemini-2.5-flash": ModelPrice(0.30, 2.50),
    "gemini-2.5-pro": ModelPrice(1.25, 10.00),
    # DeepSeek
    "deepseek-chat": ModelPrice(0.27, 1.10),
    "deepseek-reasoner": ModelPrice(0.55, 2.19),
    # GLM (Z.ai)
    "glm-4.6": ModelPrice(0.60, 2.20),
    "glm-4.5-air": ModelPrice(0.20, 1.10),
    # Embeddings (OpenAI) — cobram so input; output_usd = 0.
    "text-embedding-3-small": ModelPrice(0.02, 0.00),
    "text-embedding-3-large": ModelPrice(0.13, 0.00),
}

_UNKNOWN_MODEL_PRICE = ModelPrice(15.00, 75.00)


def cost_micro_usd(model: str, prompt_tokens: int, completion_tokens: int) -> int:
    price = PRICES.get(model)
    if price is None:
        logger.warning(
            "modelo sem preco na tabela — usando default conservador",
            extra={"model": model},
        )
        price = _UNKNOWN_MODEL_PRICE
    cost_usd = (
        prompt_tokens * price.input_usd_per_1m + completion_tokens * price.output_usd_per_1m
    ) / 1_000_000
    return round(cost_usd * MICRO_USD)


def micro_to_usd(micro: int) -> float:
    return micro / MICRO_USD
