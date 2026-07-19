from ai.config import MICRO_USD
from ai.gateway.pricing import _UNKNOWN_MODEL_PRICE, cost_micro_usd, micro_to_usd


def test_known_model_cost_math() -> None:
    # gpt-4o-mini: $0.15/1M in, $0.60/1M out
    # 1M prompt + 1M completion = 0.15 + 0.60 = $0.75
    assert cost_micro_usd("gpt-4o-mini", 1_000_000, 1_000_000) == round(0.75 * MICRO_USD)


def test_small_usage_rounds_but_never_negative() -> None:
    micro = cost_micro_usd("gpt-4o-mini", 100, 50)
    assert micro >= 0
    # 100*0.15/1M + 50*0.60/1M = 0.000045 USD = 45 micro
    assert micro == 45


def test_unknown_model_uses_conservative_default() -> None:
    micro = cost_micro_usd("modelo-misterioso", 1_000_000, 1_000_000)
    expected_usd = _UNKNOWN_MODEL_PRICE.input_usd_per_1m + _UNKNOWN_MODEL_PRICE.output_usd_per_1m
    assert micro == round(expected_usd * MICRO_USD)
    # conservador = caro (fail-safe): mais caro que qualquer modelo tabelado barato
    assert micro > cost_micro_usd("gpt-4o-mini", 1_000_000, 1_000_000)


def test_micro_to_usd_roundtrip() -> None:
    assert micro_to_usd(1_000_000) == 1.0
    assert micro_to_usd(45) == 0.000045
