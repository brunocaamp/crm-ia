import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { and, cosineDistance, eq, gt, isNull, or, sql } from 'drizzle-orm';
import {
  AiChatClientService,
  type GatewayContext,
} from '../ai-client/ai-chat-client.service';
import { TenantContextService } from '../context/tenant-context.service';
import { memories, memoryConsent, projects } from '../db/schema';
import { TenantDbService, type TenantTx } from '../db/tenant-db.service';

export const MEMORY_CAPTURE_TOPIC = 'ai.memory.capture';

// Payload do evento de captura (event-driven, fora do request).
export interface MemoryCapturePayload {
  projectId: string;
  userId: string;
  conversationId: string;
  userText: string;
  assistantText: string;
}

export interface RetrievedMemory {
  content: string;
  distance: number;
}

// Config env-driven (mesmo padrao do bus/token). Lida a cada uso, nao cacheada.
const MEMORY_EMBEDDING_MODEL = () =>
  process.env.MEMORY_EMBEDDING_MODEL ?? 'text-embedding-3-large';
const MEMORY_SUMMARY_MODEL = () => process.env.MEMORY_SUMMARY_MODEL ?? 'fast';
const MEMORY_TTL_DAYS = () => Number(process.env.MEMORY_TTL_DAYS ?? 90);
const MEMORY_TOP_K = () => Number(process.env.MEMORY_RETRIEVAL_TOP_K ?? 5);
// Distancia de cosseno (0 = identico, 2 = oposto). So injeta memoria abaixo
// deste limiar — filtro de relevancia (higiene).
const MEMORY_MAX_DISTANCE = () =>
  Number(process.env.MEMORY_RETRIEVAL_MAX_DISTANCE ?? 0.6);

const NO_MEMORY_SENTINEL = 'NADA';
const SUMMARY_SYSTEM_PROMPT =
  'Voce extrai UMA nota duravel e concisa sobre o usuario a partir de uma ' +
  'troca de mensagens, para ajudar em conversas futuras (preferencias, fatos, ' +
  'contexto do projeto). Responda apenas a nota, em uma frase curta. Se nao ' +
  `houver nada digno de memoria, responda exatamente: ${NO_MEMORY_SENTINEL}`;

// Memoria de longo prazo PRIVADA POR USUARIO (F1-T3). RLS isola por tenant
// (camada dura); project_id + user_id sao o restante do namespace, aplicados
// como WHERE em TODA leitura/escrita. Metodos do caminho de request leem
// tenant/usuario do contexto; captureFromEnvelope (worker) recebe tenantId
// explicito (roda fora do request).
@Injectable()
export class MemoryService {
  private readonly logger = new Logger(MemoryService.name);

  constructor(
    private readonly tenantDb: TenantDbService,
    private readonly tenantContext: TenantContextService,
    private readonly aiChatClient: AiChatClientService,
  ) {}

  private get tenantId(): string {
    return this.tenantContext.getTenantId();
  }

  private get userId(): string {
    const principal = this.tenantContext.getPrincipal();
    if (!principal) {
      throw new Error('Sem contexto de usuario na request corrente');
    }
    return principal.userId;
  }

  // ---- consentimento --------------------------------------------------------

  async getConsent(projectId: string): Promise<{ optedIn: boolean }> {
    const tenantId = this.tenantId;
    const userId = this.userId;
    return this.tenantDb.withTenant(tenantId, async (tx) => {
      await this.assertProjectExists(tx, projectId);
      return { optedIn: await this.readConsent(tx, projectId, userId) };
    });
  }

  async setConsent(
    projectId: string,
    optedIn: boolean,
  ): Promise<{ optedIn: boolean }> {
    const tenantId = this.tenantId;
    const userId = this.userId;
    return this.tenantDb.withTenant(tenantId, async (tx) => {
      await this.assertProjectExists(tx, projectId);
      await tx
        .insert(memoryConsent)
        .values({ tenantId, projectId, userId, optedIn })
        .onConflictDoUpdate({
          target: [
            memoryConsent.tenantId,
            memoryConsent.projectId,
            memoryConsent.userId,
          ],
          set: { optedIn, updatedAt: new Date() },
        });
      return { optedIn };
    });
  }

  // Usado pelo ConversationsService (gate de request). Le tenant/usuario do
  // contexto — barato, uma leitura.
  async isOptedIn(projectId: string): Promise<boolean> {
    const tenantId = this.tenantId;
    const userId = this.userId;
    return this.tenantDb.withTenant(tenantId, (tx) =>
      this.readConsent(tx, projectId, userId),
    );
  }

  private async readConsent(
    tx: TenantTx,
    projectId: string,
    userId: string,
  ): Promise<boolean> {
    const [row] = await tx
      .select({ optedIn: memoryConsent.optedIn })
      .from(memoryConsent)
      .where(
        and(
          eq(memoryConsent.projectId, projectId),
          eq(memoryConsent.userId, userId),
        ),
      );
    return row?.optedIn ?? false;
  }

  // ---- retrieval (RAG, no request) -----------------------------------------

  // Embeda a query e busca as memorias mais similares do PROPRIO usuario no
  // projeto, nao expiradas, acima do limiar de relevancia. Degrada gracioso:
  // qualquer falha (gateway, embedding) retorna [] e o chat segue sem RAG.
  async retrieveForChat(
    projectId: string,
    queryText: string,
  ): Promise<RetrievedMemory[]> {
    const tenantId = this.tenantId;
    const userId = this.userId;

    const embedding = await this.embed(queryText, { tenantId, projectId });
    if (!embedding) {
      return [];
    }

    // cosineDistance tipa como unknown; sql<number> fixa o tipo do valor lido.
    const distance = sql<number>`${cosineDistance(memories.embedding, embedding)}`;
    const rows = await this.tenantDb.withTenant(tenantId, (tx) =>
      tx
        .select({ content: memories.content, distance })
        .from(memories)
        .where(
          and(
            eq(memories.projectId, projectId),
            eq(memories.userId, userId),
            or(isNull(memories.expiresAt), gt(memories.expiresAt, new Date())),
          ),
        )
        .orderBy(distance)
        .limit(MEMORY_TOP_K()),
    );
    const maxDistance = MEMORY_MAX_DISTANCE();
    return rows.filter((r) => r.distance <= maxDistance);
  }

  // ---- captura (worker, fora do request) -----------------------------------

  async captureFromEnvelope(
    tenantId: string,
    payload: MemoryCapturePayload,
  ): Promise<void> {
    const { projectId, userId, conversationId, userText, assistantText } =
      payload;

    // Re-checa consentimento no momento da escrita: opt-out entre o publish e
    // o processamento nao pode gravar nada (garantia "sem opt-in, nada persiste"
    // mesmo com evento em voo).
    const optedIn = await this.tenantDb.withTenant(tenantId, (tx) =>
      this.readConsent(tx, projectId, userId),
    );
    if (!optedIn) {
      return;
    }

    const summary = await this.summarize(userText, assistantText, {
      tenantId,
      projectId,
    });
    if (!summary) {
      return;
    }

    const embedding = await this.embed(summary, { tenantId, projectId });
    if (!embedding) {
      return;
    }

    const expiresAt = new Date(
      Date.now() + MEMORY_TTL_DAYS() * 24 * 60 * 60 * 1000,
    );
    await this.tenantDb.withTenant(tenantId, (tx) =>
      tx.insert(memories).values({
        tenantId,
        projectId,
        userId,
        conversationId,
        content: summary,
        embedding,
        expiresAt,
      }),
    );
  }

  // ---- LGPD ----------------------------------------------------------------

  async exportForUser(projectId: string) {
    const tenantId = this.tenantId;
    const userId = this.userId;
    return this.tenantDb.withTenant(tenantId, async (tx) => {
      await this.assertProjectExists(tx, projectId);
      return tx
        .select({
          id: memories.id,
          content: memories.content,
          conversationId: memories.conversationId,
          createdAt: memories.createdAt,
          expiresAt: memories.expiresAt,
        })
        .from(memories)
        .where(
          and(eq(memories.projectId, projectId), eq(memories.userId, userId)),
        );
    });
  }

  async deleteForUser(projectId: string): Promise<{ deleted: number }> {
    const tenantId = this.tenantId;
    const userId = this.userId;
    return this.tenantDb.withTenant(tenantId, async (tx) => {
      await this.assertProjectExists(tx, projectId);
      const deleted = await tx
        .delete(memories)
        .where(
          and(eq(memories.projectId, projectId), eq(memories.userId, userId)),
        )
        .returning({ id: memories.id });
      return { deleted: deleted.length };
    });
  }

  // ---- helpers -------------------------------------------------------------

  private async summarize(
    userText: string,
    assistantText: string,
    ctx: GatewayContext,
  ): Promise<string | null> {
    const result = await this.aiChatClient.createChatCompletion(
      [
        { role: 'system', content: SUMMARY_SYSTEM_PROMPT },
        {
          role: 'user',
          content: `Usuario: ${userText}\n\nAssistente: ${assistantText}`,
        },
      ],
      MEMORY_SUMMARY_MODEL(),
      ctx,
    );
    if (result.kind === 'error') {
      this.logger.warn(
        `resumo de memoria falhou (${result.status}: ${result.body.error.code}) — pulando captura`,
      );
      return null;
    }
    const note = result.content.trim();
    if (!note || note.toUpperCase().includes(NO_MEMORY_SENTINEL)) {
      return null;
    }
    return note;
  }

  private async embed(
    text: string,
    ctx: GatewayContext,
  ): Promise<number[] | null> {
    const result = await this.aiChatClient.createEmbedding(
      [text],
      MEMORY_EMBEDDING_MODEL(),
      ctx,
    );
    if (result.kind === 'error') {
      this.logger.warn(
        `embedding de memoria falhou (${result.status}: ${result.body.error.code})`,
      );
      return null;
    }
    return result.embeddings[0] ?? null;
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
}
