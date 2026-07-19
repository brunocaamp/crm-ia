import { Controller, Get } from '@nestjs/common';
import {
  HealthCheck,
  HealthCheckResult,
  HealthCheckService,
} from '@nestjs/terminus';
import { Public } from '../authz/public.decorator';
import { PostgresHealthIndicator } from './indicators/postgres.health-indicator';
import { RedisHealthIndicator } from './indicators/redis.health-indicator';

@Controller()
export class HealthController {
  constructor(
    private readonly health: HealthCheckService,
    private readonly postgres: PostgresHealthIndicator,
    private readonly redis: RedisHealthIndicator,
  ) {}

  // Liveness: o processo esta de pe, sem checar dependencias.
  @Public()
  @Get('health')
  liveness(): { status: string } {
    return { status: 'ok' };
  }

  // Readiness: da pra servir trafego de negocio de verdade (Postgres + Redis
  // alcancaveis). Nao inclui o services/ai de proposito — acoplar a
  // prontidao da API a disponibilidade do servico de IA criaria falha em
  // cascata por um problema que nao afeta o resto da API.
  @Public()
  @Get('ready')
  @HealthCheck()
  readiness(): Promise<HealthCheckResult> {
    return this.health.check([
      () => this.postgres.check('postgres'),
      () => this.redis.check('redis'),
    ]);
  }
}
