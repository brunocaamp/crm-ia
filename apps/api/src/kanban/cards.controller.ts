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
import { CardsService } from './cards.service';
import { CreateCardDto } from './dto/create-card.dto';
import { MoveCardDto } from './dto/move-card.dto';
import { UpdateCardDto } from './dto/update-card.dto';

// Cards aninhados sob um board. Entidade de trabalho: tudo Role.USER (qualquer
// membro do tenant gerencia tarefas, como conversations/messages). Sem checagem
// de dono — decisao explicita do modulo.
@Controller('boards/:boardId/cards')
export class CardsController {
  constructor(private readonly cardsService: CardsService) {}

  @Get()
  @Roles(Role.USER)
  list(@Param('boardId', ParseUUIDPipe) boardId: string) {
    return this.cardsService.list(boardId);
  }

  @Post()
  @Roles(Role.USER)
  create(
    @Param('boardId', ParseUUIDPipe) boardId: string,
    @Body() dto: CreateCardDto,
  ) {
    return this.cardsService.create(boardId, dto);
  }

  @Patch(':id')
  @Roles(Role.USER)
  update(
    @Param('boardId', ParseUUIDPipe) boardId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateCardDto,
  ) {
    return this.cardsService.update(boardId, id, dto);
  }

  // Move persiste a nova ordem e emite kanban.card.moved. Endpoint dedicado
  // (nao PATCH) porque a semantica e reordenacao, nao edicao de campo.
  @Post(':id/move')
  @Roles(Role.USER)
  @HttpCode(HttpStatus.OK)
  move(
    @Param('boardId', ParseUUIDPipe) boardId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: MoveCardDto,
  ) {
    return this.cardsService.move(boardId, id, dto);
  }

  @Delete(':id')
  @Roles(Role.USER)
  @HttpCode(HttpStatus.NO_CONTENT)
  remove(
    @Param('boardId', ParseUUIDPipe) boardId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.cardsService.remove(boardId, id);
  }
}
