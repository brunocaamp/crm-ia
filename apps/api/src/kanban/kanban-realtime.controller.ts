import { Controller, type MessageEvent, Sse } from '@nestjs/common';
import { Observable } from 'rxjs';
import { Role } from '../authz/role';
import { Roles } from '../authz/roles.decorator';
import { TenantContextService } from '../context/tenant-context.service';
import { KanbanRealtimeService } from './kanban-realtime.service';

// Endpoint SSE de realtime do Kanban (F3-T2). @Sse (evento gerado no servidor),
// diferente do @Res() cru das conversations (que faz relay de um upstream axios).
// Protegido pelo JwtAuthGuard global — o Bearer chega injetado pelo Route Handler
// do Next; o TenantContextInterceptor resolve o tenant do JWT. Role.USER: qualquer
// membro do tenant observa as mudancas (mesma matriz de leitura de cards).
//
// 🔒 O tenant vem SEMPRE do contexto (getTenantId lanca se ausente), nunca de
// query/param — um cliente nao escolhe qual canal assinar.
@Controller('kanban')
export class KanbanRealtimeController {
  constructor(
    private readonly realtime: KanbanRealtimeService,
    private readonly tenantContext: TenantContextService,
  ) {}

  @Sse('stream')
  @Roles(Role.USER)
  stream(): Observable<MessageEvent> {
    return this.realtime.stream(this.tenantContext.getTenantId());
  }
}
