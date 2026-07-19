FROM python:3.13-slim

RUN pip install --no-cache-dir uv

WORKDIR /app

# Copia so os manifests primeiro para cachear a instalacao de dependencias
# separada do codigo (rebuild de codigo nao reinstala tudo de novo).
# --no-install-project na 1a passada: o pacote local ainda nao tem src/
# copiado, so as dependencias externas podem ser instaladas aqui.
COPY pyproject.toml uv.lock README.md ./
RUN uv sync --frozen --no-dev --no-install-project

COPY src ./src
RUN uv sync --frozen --no-dev

ENV PATH="/app/.venv/bin:$PATH"

EXPOSE 8000

CMD ["uv", "run", "uvicorn", "ai.main:app", "--host", "0.0.0.0", "--port", "8000"]
