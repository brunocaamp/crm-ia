import pytest


@pytest.fixture
def anyio_backend() -> str:
    # Plugin pytest do anyio (ja vem com fastapi/httpx): testes async marcados
    # com @pytest.mark.anyio rodam no asyncio, sem pytest-asyncio.
    return "asyncio"
