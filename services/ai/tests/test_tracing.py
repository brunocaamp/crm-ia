import re

from fastapi.testclient import TestClient

from ai.main import app

client = TestClient(app)

_TRACE_ID_RE = re.compile(r"^[0-9a-f]{32}$")


def test_health_response_carries_a_well_formed_trace_id() -> None:
    response = client.get("/health")
    trace_id = response.headers.get("X-Trace-Id")
    assert trace_id is not None
    assert _TRACE_ID_RE.match(trace_id), f"trace id mal formado: {trace_id!r}"


def test_each_request_gets_a_distinct_trace_id() -> None:
    first = client.get("/health").headers["X-Trace-Id"]
    second = client.get("/health").headers["X-Trace-Id"]
    assert first != second
