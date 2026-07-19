import { Controller, Get } from '@nestjs/common';
import { Role } from '../authz/role';
import { Roles } from '../authz/roles.decorator';
import { TenantsService } from './tenants.service';

// Protegido pelo JwtAuthGuard global; @Roles(Role.USER) = qualquer membro
// autenticado do tenant (piso mais baixo da hierarquia).
@Controller('tenants')
export class TenantsController {
  constructor(private readonly tenantsService: TenantsService) {}

  @Get('current')
  @Roles(Role.USER)
  getCurrent() {
    return this.tenantsService.getCurrent();
  }
}
