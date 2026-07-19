"""Gera uma trace de exemplo no Langfuse pra confirmar a conexao (F0-T6).

Uso: uv run python scripts/send_example_trace.py

Precisa de LANGFUSE_PUBLIC_KEY e LANGFUSE_SECRET_KEY no ambiente (.env local,
nunca commitado). Depois de rodar, confira a trace "f0-t6-wiring-check" na UI
do Langfuse (a URL impressa aqui leva direto pra ela).
"""

import sys

from dotenv import find_dotenv, load_dotenv

from ai.langfuse_client import build_client, create_example_trace

# find_dotenv() sobe a arvore de diretorios a partir do cwd ate achar um
# .env — pega o da raiz do monorepo mesmo rodando de dentro de services/ai.
load_dotenv(find_dotenv(usecwd=True))


def main() -> None:
    client = build_client()
    url = create_example_trace(client)
    if url:
        print(f"Trace enviada. Confira em: {url}")
    else:
        print("Trace enviada, mas nao foi possivel montar a URL de conferencia.")


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(f"Falha ao enviar trace de exemplo para o Langfuse: {error}", file=sys.stderr)
        sys.exit(1)
