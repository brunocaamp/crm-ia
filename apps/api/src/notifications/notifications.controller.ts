import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
} from '@nestjs/common';
import { Role } from '../authz/role';
import { Roles } from '../authz/roles.decorator';
import { TenantContextService } from '../context/tenant-context.service';
import { NotificationsService } from './notifications.service';

// Caixa de entrada in-app (F3-T6). `Role.USER`: notificação é de qualquer
// membro do tenant.
//
// 🔒 O usuário vem SEMPRE do principal autenticado, nunca de query/param —
// não existe rota para ler a caixa de outra pessoa (padrão LGPD da F1-T3).
@Controller('notifications')
export class NotificationsController {
  constructor(
    private readonly notifications: NotificationsService,
    private readonly tenantContext: TenantContextService,
  ) {}

  private get principal(): { tenantId: string; userId: string } {
    const principal = this.tenantContext.getPrincipal();
    if (!principal) {
      throw new Error('Sem contexto de tenant na request corrente');
    }
    return { tenantId: principal.tenantId, userId: principal.userId };
  }

  @Get()
  @Roles(Role.USER)
  list(@Query('unread') unread?: string, @Query('limit') limit?: string) {
    const { tenantId, userId } = this.principal;
    return this.notifications.listForUser(tenantId, userId, {
      unreadOnly: unread === 'true',
      limit: Number(limit) || undefined,
    });
  }

  @Get('unread-count')
  @Roles(Role.USER)
  async unreadCount() {
    const { tenantId, userId } = this.principal;
    return { unread: await this.notifications.unreadCount(tenantId, userId) };
  }

  @Post(':id/read')
  @Roles(Role.USER)
  @HttpCode(HttpStatus.OK)
  markRead(@Param('id', ParseUUIDPipe) id: string) {
    const { tenantId, userId } = this.principal;
    return this.notifications.markRead(tenantId, userId, id);
  }
}
