import {
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  UseGuards,
} from '@nestjs/common';
import { Public } from '../authz/public.decorator';
import { FoldersService } from '../folders/folders.service';
import { ProjectsService } from '../projects/projects.service';
import { InternalServiceGuard } from './internal-service.guard';

// Server-to-server (F1-T6): o server MCP do CRM (services/ai) le projetos/
// pastas do tenant sem JWT de usuario. @Public pula o JwtAuthGuard global;
// InternalServiceGuard e a auth real aqui (token de servico + tenant no
// header). So leitura — nenhuma rota de escrita exposta.
@Controller('internal/crm')
@Public()
@UseGuards(InternalServiceGuard)
export class InternalCrmController {
  constructor(
    private readonly projectsService: ProjectsService,
    private readonly foldersService: FoldersService,
  ) {}

  @Get('projects')
  listProjects() {
    return this.projectsService.list();
  }

  @Get('projects/:id')
  getProject(@Param('id', ParseUUIDPipe) id: string) {
    return this.projectsService.findOne(id);
  }

  @Get('folders')
  listFolders() {
    return this.foldersService.list();
  }
}
