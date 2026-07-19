import { INestApplication } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';
import { configureApp } from '../src/app.config';
import { AppModule } from '../src/app.module';

jest.setTimeout(30000);

describe('Health (e2e)', () => {
  let app: INestApplication<App>;

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleFixture.createNestApplication();
    configureApp(app);
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it('GET /health is public and reports liveness without checking dependencies', async () => {
    const res = await request(app.getHttpServer()).get('/health').expect(200);
    expect(res.body).toEqual({ status: 'ok' });
  });

  it('GET /ready is public and reports readiness (Postgres + Redis reachable)', async () => {
    const res = await request(app.getHttpServer()).get('/ready').expect(200);
    const body = res.body as { status: string; info?: Record<string, unknown> };
    expect(body.status).toBe('ok');
    expect(body.info).toHaveProperty('postgres');
    expect(body.info).toHaveProperty('redis');
  });
});
