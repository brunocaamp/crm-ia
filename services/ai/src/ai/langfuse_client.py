"""Cliente Langfuse (F0-T6) — conectado via env, sem agentes reais ainda.

Credenciais: LANGFUSE_PUBLIC_KEY / LANGFUSE_SECRET_KEY / LANGFUSE_HOST (default
https://cloud.langfuse.com), nunca hardcoded. O client SO e construido quando
alguem chama build_client()/create_example_trace() — nao no import deste
modulo nem no boot do FastAPI (ai.main nunca importa este arquivo). Sem
credenciais configuradas, o resto do app sobe normalmente; so quem tenta usar
o Langfuse (o script de exemplo, ou agentes reais no futuro) precisa delas.
"""

from langfuse import Langfuse


def build_client() -> Langfuse:
    return Langfuse()


def create_example_trace(client: Langfuse) -> str | None:
    """Cria uma trace de exemplo no Langfuse e devolve a URL para conferir na
    UI (ou None se o SDK nao souber montar a URL). Usado por
    scripts/send_example_trace.py para provar a conexao antes de haver
    agentes reais gerando traces.
    """
    trace_id: str | None = None
    with client.start_as_current_observation(
        name="f0-t6-wiring-check",
        as_type="span",
        input={"note": "trace de exemplo — confirma que o SDK do Langfuse esta conectado"},
    ) as span:
        span.update(output={"status": "ok"})
        trace_id = client.get_current_trace_id()

    client.flush()
    return client.get_trace_url(trace_id=trace_id) if trace_id else None
