import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
} from '@nestjs/common';
import { Role } from '../authz/role';
import { Roles } from '../authz/roles.decorator';
import { ColumnsService } from './columns.service';
import { CreateColumnDto } from './dto/create-column.dto';
import { UpdateColumnDto } from './dto/update-column.dto';

// Colunas aninhadas sob um board. Mesma matriz estrutural de boards/folders:
// list=Usuario, create=Operador, update=Gestor (inclui reordenar), delete=Admin.
@Controller('boards/:boardId/columns')
export class ColumnsController {
  constructor(private readonly columnsService: ColumnsService) {}

  @Get()
  @Roles(Role.USER)
  list(@Param('boardId', ParseUUIDPipe) boardId: string) {
    return this.columnsService.list(boardId);
  }

  @Post()
  @Roles(Role.OPERATOR)
  create(
    @Param('boardId', ParseUUIDPipe) boardId: string,
    @Body() dto: CreateColumnDto,
  ) {
    return this.columnsService.create(boardId, dto);
  }

  @Patch(':id')
  @Roles(Role.MANAGER)
  update(
    @Param('boardId', ParseUUIDPipe) boardId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateColumnDto,
  ) {
    return this.columnsService.update(boardId, id, dto);
  }

  @Delete(':id')
  @Roles(Role.ADMIN)
  @HttpCode(HttpStatus.NO_CONTENT)
  remove(
    @Param('boardId', ParseUUIDPipe) boardId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.columnsService.remove(boardId, id);
  }
}
