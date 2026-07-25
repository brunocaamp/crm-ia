import { Controller, Get } from '@nestjs/common';
import { Role } from '../authz/role';
import { Roles } from '../authz/roles.decorator';
import { TenantContextService } from '../context/tenant-context.service';
import { AiClientService } from './ai-client.service';

// Proxy read-only do BFF (F1-T7) para o servico de IA: da ao frontend a lista
// de modelos e o estado dos servers MCP SEM o browser falar direto com o
// services/ai (regra: frontend so fala com o BFF). Auth global (JwtAuthGuard) +
// Role.USER: qualquer membro autenticado do tenant le. O tenant vem SEMPRE do
// contexto (TenantContextService) — nunca de query/body.
@Controller('ai')
@Roles(Role.USER)
export class AiBffController {
  constructor(
    private readonly aiClient: AiClientService,
    private readonly tenantContext: TenantContextService,
  ) {}

  @Get('models')
  listModels() {
    return this.aiClient.listModels();
  }

  @Get('mcp/servers')
  listMcpServers() {
    return this.aiClient.listMcpServers(this.tenantContext.getTenantId());
  }
}
