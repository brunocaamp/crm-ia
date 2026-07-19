import { HttpException, Injectable, NotFoundException } from '@nestjs/common';
import { and, asc, eq } from 'drizzle-orm';
import {
  AiChatClientService,
  type GatewayChatMessage,
  type GatewayChunk,
} from '../ai-client/ai-chat-client.service';
import { TenantContextService } from '../context/tenant-context.service';
import { conversations, messages, projects } from '../db/schema';
import { TenantDbService, type TenantTx } from '../db/tenant-db.service';
import type { CreateConversationDto } from './dto/create-conversation.dto';
import type { SendMessageDto } from './dto/send-message.dto';
import type { UpdateConversationDto } from './dto/update-conversation.dto';

export interface AssistantMessageResult {
  content: string;
  model: string | null;
  provider: string | null;
  promptTokens: number | null;
  completionTokens: number | null;
  costMicroUsd: number | null;
}

// Chat persistente (F1-T2). Toda operacao roda sob withTenant (RLS); toda
// conversa/mensagem e escopada por projeto. RBAC: Role.USER para tudo — sem
// checagem de dono (decisao explicita do usuario, ver CLAUDE.md F1-T2).
@Injectable()
export class ConversationsService {
  constructor(
    private readonly tenantDb: TenantDbService,
    private readonly tenantContext: TenantContextService,
    private readonly aiChatClient: AiChatClientService,
  ) {}

  private get tenantId(): string {
    return this.tenantContext.getTenantId();
  }

  private get userId(): string | undefined {
    return this.tenantContext.getPrincipal()?.userId;
  }

  async listConversations(projectId: string) {
    const tenantId = this.tenantId;
    return this.tenantDb.withTenant(tenantId, async (tx) => {
      await this.assertProjectExists(tx, projectId);
      return tx
        .select()
        .from(conversations)
        .where(eq(conversations.projectId, projectId));
    });
  }

  async createConversation(projectId: string, dto: CreateConversationDto) {
    const tenantId = this.tenantId;
    return this.tenantDb.withTenant(tenantId, async (tx) => {
      await this.assertProjectExists(tx, projectId);
      const [created] = await tx
        .insert(conversations)
        .values({
          tenantId,
          projectId,
          title: dto.title,
          model: dto.model,
          createdBy: this.userId,
        })
        .returning();
      return created;
    });
  }

  async getConversation(projectId: string, conversationId: string) {
    const tenantId = this.tenantId;
    return this.tenantDb.withTenant(tenantId, async (tx) => {
      await this.assertProjectExists(tx, projectId);
      return this.assertConversationExists(tx, projectId, conversationId);
    });
  }

  async updateConversation(
    projectId: string,
    conversationId: string,
    dto: UpdateConversationDto,
  ) {
    const tenantId = this.tenantId;
    return this.tenantDb.withTenant(tenantId, async (tx) => {
      await this.assertProjectExists(tx, projectId);
      await this.assertConversationExists(tx, projectId, conversationId);
      const [updated] = await tx
        .update(conversations)
        .set({ title: dto.title, model: dto.model, updatedAt: new Date() })
        .where(eq(conversations.id, conversationId))
        .returning();
      return updated;
    });
  }

  async removeConversation(
    projectId: string,
    conversationId: string,
  ): Promise<void> {
    const tenantId = this.tenantId;
    await this.tenantDb.withTenant(tenantId, async (tx) => {
      await this.assertProjectExists(tx, projectId);
      await this.assertConversationExists(tx, projectId, conversationId);
      await tx
        .delete(conversations)
        .where(eq(conversations.id, conversationId));
    });
  }

  async listMessages(projectId: string, conversationId: string) {
    const tenantId = this.tenantId;
    return this.tenantDb.withTenant(tenantId, async (tx) => {
      await this.assertProjectExists(tx, projectId);
      await this.assertConversationExists(tx, projectId, conversationId);
      return this.fetchHistory(tx, conversationId);
    });
  }

  // Fase 1 do envio: valida, persiste a mensagem do usuario, RECONSTROI o
  // historico do zero (sem cache em memoria — prova literal do criterio de
  // aceite) e abre o stream no gateway. A transacao fecha aqui — o stream em
  // si roda FORA de qualquer transacao (uma chamada de LLM pode levar dezenas
  // de segundos; nao faz sentido segurar uma conexao do pool o tempo todo).
  async beginSendMessage(
    projectId: string,
    conversationId: string,
    dto: SendMessageDto,
  ): Promise<{ chunks: AsyncIterable<GatewayChunk> }> {
    const tenantId = this.tenantId;
    const { conversation, history } = await this.tenantDb.withTenant(
      tenantId,
      async (tx) => {
        await this.assertProjectExists(tx, projectId);
        const conversation = await this.assertConversationExists(
          tx,
          projectId,
          conversationId,
        );

        await tx.insert(messages).values({
          tenantId,
          conversationId,
          role: 'user',
          content: dto.content,
        });

        const history = await this.fetchHistory(tx, conversationId);
        return { conversation, history };
      },
    );

    const gatewayMessages: GatewayChatMessage[] = history.map((m) => ({
      role: m.role,
      content: m.content,
    }));

    const result = await this.aiChatClient.streamChatCompletion({
      tenantId,
      projectId,
      sessionId: conversationId,
      model: dto.model ?? conversation.model,
      messages: gatewayMessages,
    });

    if (result.kind === 'error') {
      // Repassa o mesmo status/corpo que o gateway devolveu (cost cap, modelo
      // desconhecido, nenhum provedor disponivel etc.) — a mensagem do
      // usuario ja foi salva acima, entao nao se perde mesmo sem resposta.
      throw new HttpException(result.body, result.status);
    }
    return { chunks: result.chunks };
  }

  // Fase 2: chamada separada, curta, depois que o stream (bem ou mal
  // sucedido) terminou no controller.
  async completeAssistantMessage(
    conversationId: string,
    data: AssistantMessageResult,
  ) {
    const tenantId = this.tenantId;
    return this.tenantDb.withTenant(tenantId, async (tx) => {
      const [saved] = await tx
        .insert(messages)
        .values({
          tenantId,
          conversationId,
          role: 'assistant',
          content: data.content,
          model: data.model,
          provider: data.provider,
          promptTokens: data.promptTokens,
          completionTokens: data.completionTokens,
          costMicroUsd: data.costMicroUsd,
        })
        .returning();
      return saved;
    });
  }

  private async fetchHistory(tx: TenantTx, conversationId: string) {
    return tx
      .select()
      .from(messages)
      .where(eq(messages.conversationId, conversationId))
      .orderBy(asc(messages.createdAt), asc(messages.id));
  }

  private async assertProjectExists(
    tx: TenantTx,
    projectId: string,
  ): Promise<void> {
    const [row] = await tx
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.id, projectId));
    if (!row) {
      throw new NotFoundException('Projeto nao encontrado');
    }
  }

  private async assertConversationExists(
    tx: TenantTx,
    projectId: string,
    conversationId: string,
  ) {
    const [row] = await tx
      .select()
      .from(conversations)
      .where(
        and(
          eq(conversations.id, conversationId),
          eq(conversations.projectId, projectId),
        ),
      );
    if (!row) {
      throw new NotFoundException('Conversa nao encontrada');
    }
    return row;
  }
}
