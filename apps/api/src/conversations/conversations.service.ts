import {
  HttpException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { and, asc, eq } from 'drizzle-orm';
import {
  AiChatClientService,
  type GatewayChatMessage,
  type GatewayChunk,
} from '../ai-client/ai-chat-client.service';
import { EVENT_BUS, type EventPublisher } from '../bus/event-bus.interface';
import { OutboundContextService } from '../context/outbound-context.service';
import { TenantContextService } from '../context/tenant-context.service';
import { conversations, messages, projects } from '../db/schema';
import { TenantDbService, type TenantTx } from '../db/tenant-db.service';
import {
  MEMORY_CAPTURE_TOPIC,
  MemoryService,
  type MemoryCapturePayload,
} from '../memory/memory.service';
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

// Formata as memorias recuperadas como um bloco de contexto para o system prompt.
function buildMemoryContext(notes: string[]): string {
  const bullets = notes.map((n) => `- ${n}`).join('\n');
  return (
    'Contexto relevante da memoria de longo prazo do usuario (use se ajudar; ' +
    `ignore se nao for relevante):\n${bullets}`
  );
}

// Chat persistente (F1-T2) + RAG opt-in (F1-T3). Toda operacao roda sob
// withTenant (RLS); toda conversa/mensagem e escopada por projeto. RBAC:
// Role.USER para tudo — sem checagem de dono (ver CLAUDE.md F1-T2).
@Injectable()
export class ConversationsService {
  constructor(
    private readonly tenantDb: TenantDbService,
    private readonly tenantContext: TenantContextService,
    private readonly aiChatClient: AiChatClientService,
    private readonly memoryService: MemoryService,
    private readonly outboundContext: OutboundContextService,
    @Inject(EVENT_BUS) private readonly eventBus: EventPublisher,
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
  ): Promise<{ chunks: AsyncIterable<GatewayChunk>; optedIn: boolean }> {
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

    // RAG opt-in (F1-T3): so recupera memoria se o usuario optou. Feito FORA da
    // transacao acima (embeda a query no gateway — chamada de rede). Degrada
    // gracioso: retrieveForChat retorna [] em qualquer falha, chat segue igual.
    const optedIn = await this.memoryService.isOptedIn(projectId);
    const gatewayMessages: GatewayChatMessage[] = [];
    if (optedIn) {
      const memoriesFound = await this.memoryService.retrieveForChat(
        projectId,
        dto.content,
      );
      if (memoriesFound.length > 0) {
        gatewayMessages.push({
          role: 'system',
          content: buildMemoryContext(memoriesFound.map((m) => m.content)),
        });
      }
    }
    gatewayMessages.push(
      ...history.map((m) => ({ role: m.role, content: m.content })),
    );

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
    return { chunks: result.chunks, optedIn };
  }

  // Publica o evento de captura de memoria (F1-T3). Chamado pelo controller
  // DEPOIS do turno, se opt-in. Publish e event-driven: o resumo+embedding
  // (trabalho lento) roda no MemoryConsumer, fora do request. Sem opt-in, o
  // controller nem chama isto — nada e publicado (nada persiste).
  async captureMemory(
    projectId: string,
    conversationId: string,
    userText: string,
    assistantText: string,
  ): Promise<void> {
    const userId = this.userId;
    if (!userId || !assistantText.trim()) {
      return;
    }
    const envelope =
      this.outboundContext.buildEventEnvelope<MemoryCapturePayload>(
        MEMORY_CAPTURE_TOPIC,
        { projectId, userId, conversationId, userText, assistantText },
      );
    await this.eventBus.publish(MEMORY_CAPTURE_TOPIC, envelope);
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
