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
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { Role } from '../authz/role';
import { Roles } from '../authz/roles.decorator';
import type { GatewayUsage } from '../ai-client/ai-chat-client.service';
import { ConversationsService } from './conversations.service';
import { CreateConversationDto } from './dto/create-conversation.dto';
import { SendMessageDto } from './dto/send-message.dto';
import { UpdateConversationDto } from './dto/update-conversation.dto';

const MICRO_USD = 1_000_000;

// Chat de projeto (F1-T2). RBAC: Role.USER em tudo — qualquer membro
// autenticado do tenant ve/edita/apaga conversas do projeto (decisao
// explicita do usuario; sem checagem de dono, ver CLAUDE.md).
@Controller('projects/:projectId/conversations')
@Roles(Role.USER)
export class ConversationsController {
  constructor(private readonly conversationsService: ConversationsService) {}

  @Get()
  list(@Param('projectId', ParseUUIDPipe) projectId: string) {
    return this.conversationsService.listConversations(projectId);
  }

  @Post()
  create(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Body() dto: CreateConversationDto,
  ) {
    return this.conversationsService.createConversation(projectId, dto);
  }

  @Get(':id')
  get(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.conversationsService.getConversation(projectId, id);
  }

  @Patch(':id')
  update(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateConversationDto,
  ) {
    return this.conversationsService.updateConversation(projectId, id, dto);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  remove(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.conversationsService.removeConversation(projectId, id);
  }

  @Get(':id/messages')
  listMessages(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.conversationsService.listMessages(projectId, id);
  }

  // @Res() sem passthrough: controle manual total da resposta — e o unico
  // jeito de streamar SSE de verdade (Nest nao serializa nada sozinho aqui;
  // o proprio handler chama res.write()/res.end()). Erro ANTES do stream
  // comecar (cost cap, modelo desconhecido etc.) ainda vira HttpException
  // normal — beginSendMessage lanca antes de qualquer byte ser escrito.
  @Post(':id/messages')
  async sendMessage(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('id', ParseUUIDPipe) conversationId: string,
    @Body() dto: SendMessageDto,
    @Res() res: Response,
  ): Promise<void> {
    const { chunks, optedIn } =
      await this.conversationsService.beginSendMessage(
        projectId,
        conversationId,
        dto,
      );

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    let content = '';
    let model: string | null = null;
    let provider: string | null = null;
    let usage: GatewayUsage | undefined;

    try {
      for await (const chunk of chunks) {
        model = chunk.model;
        provider = chunk.provider;
        const delta = chunk.choices[0]?.delta;
        if (delta?.content) {
          content += delta.content;
        }
        if (chunk.usage) {
          usage = chunk.usage;
        }
        res.write(`data: ${JSON.stringify(chunk)}\n\n`);
      }
    } catch {
      // Erro NO MEIO do stream (o gateway ja envia um chunk de erro
      // sanitizado antes de encerrar, ver F1-T1) — melhor persistir o que foi
      // gerado ate aqui do que perder a resposta parcial.
    }

    // finally garante res.end(): se completeAssistantMessage falhar (headers
    // ja foram enviados, entao um throw normal deixaria a conexao pendurada
    // pra sempre — o cliente esperando um corpo que nunca fecha).
    try {
      const saved = await this.conversationsService.completeAssistantMessage(
        conversationId,
        {
          content,
          model,
          provider,
          promptTokens: usage?.prompt_tokens ?? null,
          completionTokens: usage?.completion_tokens ?? null,
          costMicroUsd:
            usage?.cost_usd != null
              ? Math.round(usage.cost_usd * MICRO_USD)
              : null,
        },
      );
      res.write(
        `data: ${JSON.stringify({ event: 'message.persisted', messageId: saved.id, conversationId })}\n\n`,
      );
    } catch {
      res.write(
        `data: ${JSON.stringify({ event: 'message.persist_failed', conversationId })}\n\n`,
      );
    } finally {
      // Captura de memoria (F1-T3): so publica o evento se o usuario optou.
      // Publish e barato (XADD); resumo+embedding rodam no worker, fora daqui.
      // Best-effort: falha ao publicar nao derruba a resposta ja entregue.
      if (optedIn) {
        try {
          await this.conversationsService.captureMemory(
            projectId,
            conversationId,
            dto.content,
            content,
          );
        } catch {
          // logado pelo bus; nao afeta a resposta.
        }
      }
      res.write('data: [DONE]\n\n');
      res.end();
    }
  }
}
