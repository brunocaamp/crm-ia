import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Put,
} from '@nestjs/common';
import { Role } from '../authz/role';
import { Roles } from '../authz/roles.decorator';
import { SetConsentDto } from './dto/set-consent.dto';
import { MemoryService } from './memory.service';

// Memoria por projeto (F1-T3). Tudo escopado ao PROPRIO usuario (req.user via
// contexto) — nunca aceita userId de query/body. RBAC Role.USER: cada membro
// gerencia so a propria memoria. Export/Delete = LGPD.
@Controller('projects/:projectId/memory')
@Roles(Role.USER)
export class MemoryController {
  constructor(private readonly memoryService: MemoryService) {}

  @Get('consent')
  getConsent(@Param('projectId', ParseUUIDPipe) projectId: string) {
    return this.memoryService.getConsent(projectId);
  }

  @Put('consent')
  setConsent(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Body() dto: SetConsentDto,
  ) {
    return this.memoryService.setConsent(projectId, dto.optedIn);
  }

  @Get('export')
  export(@Param('projectId', ParseUUIDPipe) projectId: string) {
    return this.memoryService.exportForUser(projectId);
  }

  @Delete()
  @HttpCode(HttpStatus.OK)
  remove(@Param('projectId', ParseUUIDPipe) projectId: string) {
    return this.memoryService.deleteForUser(projectId);
  }
}
