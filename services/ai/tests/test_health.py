import fakeredis.aioredis
from fastapi.testclient import TestClient

from ai.main import create_app
from tests.gateway.fakes import make_settings


def make_client(redis_client) -> TestClient:
    return TestClient(create_app(settings=make_settings(), redis_client=redis_client))


def test_health() -> None:
    client = make_client(fakeredis.aioredis.FakeRedis(decode_responses=True))
    response = client.get("/health")
    assert response.status_code == 200
    assert response.json() == {"status": "ok"}


def test_ready_ok_when_redis_responds() -> None:
    client = make_client(fakeredis.aioredis.FakeRedis(decode_responses=True))
    response = client.get("/ready")
    assert response.status_code == 200
    assert response.json() == {"status": "ok"}


def test_ready_503_when_redis_down() -> None:
    class BrokenRedis(fakeredis.aioredis.FakeRedis):
        async def ping(self):  # type: ignore[override]
            raise ConnectionError("redis fora do ar")

    client = make_client(BrokenRedis(decode_responses=True))
    response = client.get("/ready")
    assert response.status_code == 503
    assert response.json() == {"status": "unavailable"}
