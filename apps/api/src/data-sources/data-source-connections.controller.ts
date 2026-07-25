import {
  BadRequestException,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { Public } from '../authz/public.decorator';
import { Role } from '../authz/role';
import { Roles } from '../authz/roles.decorator';
import { TenantContextService } from '../context/tenant-context.service';
import { DataSourceConnectionsService } from './data-source-connections.service';
import { DataSourceOAuthService } from './data-source-oauth.service';
import { RefreshSchedulerService } from './refresh-scheduler.service';
import { isDataSourceProvider } from './providers';

// Conexoes de fontes de dados (F2-T1). Matriz de papel: list=Usuario,
// authorize/refresh=Gestor, delete=Admin. O callback do OAuth e @Public (o
// provedor redireciona sem JWT) — o tenant e recuperado do `state`, nunca de
// query/body. tenantId de TODA rota autenticada vem do TenantContextService.
@Controller('data-sources')
export class DataSourceConnectionsController {
  constructor(
    private readonly oauth: DataSourceOAuthService,
    private readonly connections: DataSourceConnectionsService,
    private readonly scheduler: RefreshSchedulerService,
    private readonly tenantContext: TenantContextService,
  ) {}

  // Inicia o fluxo OAuth: devolve a URL de consentimento do provedor.
  @Post('connections/:provider/authorize')
  @Roles(Role.MANAGER)
  authorize(@Param('provider') provider: string) {
    if (!isDataSourceProvider(provider)) {
      throw new BadRequestException('Provedor de fonte de dados desconhecido');
    }
    return this.oauth.beginAuthorization(provider);
  }

  // Callback do provedor. @Public: chega sem JWT. Nao valida DTO na query (o
  // provedor controla os params); le code/state cru. Redireciona ao frontend
  // quando WEB_APP_URL esta setado — nunca ecoa o erro cru do provedor.
  @Get('oauth/callback')
  @Public()
  async callback(
    @Query('code') code: string | undefined,
    @Query('state') state: string | undefined,
    @Query('error') error: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    const webAppUrl = process.env.WEB_APP_URL;
    try {
      if (error || !code || !state) {
        throw new BadRequestException('autorizacao negada ou incompleta');
      }
      const summary = await this.oauth.completeAuthorization(state, code);
      if (webAppUrl) {
        res.redirect(
          `${webAppUrl}/integrations?connected=${encodeURIComponent(summary.provider)}`,
        );
        return;
      }
      res.status(HttpStatus.OK).json({ result: 'connected', ...summary });
    } catch {
      // Mensagem generica — nunca o motivo cru (pode conter detalhe do provedor).
      if (webAppUrl) {
        res.redirect(`${webAppUrl}/integrations?error=connection_failed`);
        return;
      }
      res
        .status(HttpStatus.BAD_REQUEST)
        .json({ status: 'error', reason: 'connection_failed' });
    }
  }

  @Get('connections')
  @Roles(Role.USER)
  list() {
    return this.connections.list(this.tenantContext.getTenantId());
  }

  // Dispara um refresh manual (ops). Escopado ao tenant do contexto.
  @Post('connections/:id/refresh')
  @Roles(Role.MANAGER)
  refresh(@Param('id', ParseUUIDPipe) id: string) {
    return this.scheduler.refreshAndReschedule(
      this.tenantContext.getTenantId(),
      id,
    );
  }

  @Delete('connections/:id')
  @Roles(Role.ADMIN)
  @HttpCode(HttpStatus.NO_CONTENT)
  async remove(@Param('id', ParseUUIDPipe) id: string): Promise<void> {
    const tenantId = this.tenantContext.getTenantId();
    const deleted = await this.connections.remove(tenantId, id);
    await this.scheduler.unschedule(tenantId, deleted.id);
  }
}
