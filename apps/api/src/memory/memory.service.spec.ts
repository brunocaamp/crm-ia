import { Role } from '../authz/role';
import type {
  AiChatClientService,
  ChatResult,
  EmbeddingResult,
} from '../ai-client/ai-chat-client.service';
import { TenantContextService } from '../context/tenant-context.service';
import type { TenantDbService, TenantTx } from '../db/tenant-db.service';
import { MemoryService } from './memory.service';

const TENANT = '11111111-1111-4111-8111-111111111111';
const PROJECT = 'proj-1';
const USER = 'user-1';

// Fake tenantDb: select/from/where -> consentRows; insert/values -> captura os
// values inseridos. Cobre exatamente o subconjunto usado por MemoryService.
function fakeTenantDb(
  consentRows: Array<{ optedIn: boolean }>,
  inserted: unknown[],
) {
  const tx = {
    select: () => ({
      from: () => ({ where: () => Promise.resolve(consentRows) }),
    }),
    insert: () => ({
      values: (v: unknown) => {
        inserted.push(v);
        return Promise.resolve();
      },
    }),
  } as unknown as TenantTx;
  // withTenant exposto como mock standalone: evita o unbound-method na assercao.
  const withTenant = jest.fn(
    (_tenantId: string, fn: (tx: TenantTx) => unknown) => fn(tx),
  );
  const tenantDb = { withTenant } as unknown as TenantDbService;
  return { tenantDb, withTenant };
}

function fakeAiClient(
  overrides: Partial<{
    chat: ChatResult;
    embedding: EmbeddingResult;
  }> = {},
) {
  const createChatCompletion = jest.fn((): Promise<ChatResult> =>
    Promise.resolve(
      overrides.chat ?? {
        kind: 'ok',
        content: 'Usuario prefere respostas curtas.',
        model: 'gpt-4o-mini',
        provider: 'openai',
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      },
    ),
  );
  const createEmbedding = jest.fn((): Promise<EmbeddingResult> =>
    Promise.resolve(
      overrides.embedding ?? { kind: 'ok', embeddings: [[0.1, 0.2, 0.3]] },
    ),
  );
  return {
    client: {
      createChatCompletion,
      createEmbedding,
    } as unknown as AiChatClientService,
    createChatCompletion,
    createEmbedding,
  };
}

const PAYLOAD = {
  projectId: PROJECT,
  userId: USER,
  conversationId: 'conv-1',
  userText: 'meu nome e Bruno',
  assistantText: 'Prazer, Bruno!',
};

describe('MemoryService.captureFromEnvelope (write gate)', () => {
  it('does NOT summarize/embed/insert when the user has not opted in', async () => {
    const inserted: unknown[] = [];
    const { tenantDb } = fakeTenantDb([], inserted); // sem linha de consent = opt-out
    const ai = fakeAiClient();
    const service = new MemoryService(
      tenantDb,
      new TenantContextService(),
      ai.client,
    );

    await service.captureFromEnvelope(TENANT, PAYLOAD);

    expect(ai.createChatCompletion).not.toHaveBeenCalled();
    expect(ai.createEmbedding).not.toHaveBeenCalled();
    expect(inserted).toHaveLength(0);
  });

  it('skips insert when the summarizer returns the NADA sentinel', async () => {
    const inserted: unknown[] = [];
    const { tenantDb } = fakeTenantDb([{ optedIn: true }], inserted);
    const ai = fakeAiClient({
      chat: {
        kind: 'ok',
        content: 'NADA',
        model: 'x',
        provider: 'openai',
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      },
    });
    const service = new MemoryService(
      tenantDb,
      new TenantContextService(),
      ai.client,
    );

    await service.captureFromEnvelope(TENANT, PAYLOAD);

    expect(ai.createChatCompletion).toHaveBeenCalledTimes(1);
    expect(ai.createEmbedding).not.toHaveBeenCalled();
    expect(inserted).toHaveLength(0);
  });

  it('summarizes, embeds and inserts a memory when opted in and note is relevant', async () => {
    const inserted: Array<Record<string, unknown>> = [];
    const { tenantDb } = fakeTenantDb([{ optedIn: true }], inserted);
    const ai = fakeAiClient();
    const service = new MemoryService(
      tenantDb,
      new TenantContextService(),
      ai.client,
    );

    await service.captureFromEnvelope(TENANT, PAYLOAD);

    expect(ai.createChatCompletion).toHaveBeenCalledTimes(1);
    expect(ai.createEmbedding).toHaveBeenCalledTimes(1);
    expect(inserted).toHaveLength(1);
    expect(inserted[0]).toMatchObject({
      tenantId: TENANT,
      projectId: PROJECT,
      userId: USER,
      content: 'Usuario prefere respostas curtas.',
    });
    expect(inserted[0].embedding).toEqual([0.1, 0.2, 0.3]);
    expect(inserted[0].expiresAt).toBeInstanceOf(Date);
  });
});

describe('MemoryService.retrieveForChat (graceful degradation)', () => {
  it('returns [] when embedding the query fails (chat continues without RAG)', async () => {
    const inserted: unknown[] = [];
    const { tenantDb, withTenant } = fakeTenantDb([], inserted);
    const ai = fakeAiClient({
      embedding: {
        kind: 'error',
        status: 503,
        body: {
          error: {
            message: 'x',
            type: 'gateway_error',
            code: 'no_provider_available',
          },
        },
      },
    });
    const tenantContext = new TenantContextService();
    const service = new MemoryService(tenantDb, tenantContext, ai.client);

    const result = await tenantContext.run(
      { userId: USER, tenantId: TENANT, role: Role.USER },
      () => service.retrieveForChat(PROJECT, 'qual meu nome?'),
    );

    expect(result).toEqual([]);
    expect(withTenant).not.toHaveBeenCalled(); // nem tocou o banco
  });
});
