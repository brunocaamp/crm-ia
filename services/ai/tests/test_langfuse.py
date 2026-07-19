from unittest.mock import MagicMock

from ai.langfuse_client import create_example_trace


def test_create_example_trace_calls_the_sdk_correctly() -> None:
    span = MagicMock()
    client = MagicMock()
    client.start_as_current_observation.return_value.__enter__.return_value = span
    client.get_current_trace_id.return_value = "abc123"
    client.get_trace_url.return_value = "https://cloud.langfuse.com/trace/abc123"

    url = create_example_trace(client)

    client.start_as_current_observation.assert_called_once()
    kwargs = client.start_as_current_observation.call_args.kwargs
    assert kwargs["name"] == "f0-t6-wiring-check"
    assert kwargs["as_type"] == "span"
    span.update.assert_called_once()
    client.flush.assert_called_once()
    client.get_trace_url.assert_called_once_with(trace_id="abc123")
    assert url == "https://cloud.langfuse.com/trace/abc123"


def test_create_example_trace_returns_none_without_a_trace_id() -> None:
    span = MagicMock()
    client = MagicMock()
    client.start_as_current_observation.return_value.__enter__.return_value = span
    client.get_current_trace_id.return_value = None

    url = create_example_trace(client)

    assert url is None
    client.get_trace_url.assert_not_called()
