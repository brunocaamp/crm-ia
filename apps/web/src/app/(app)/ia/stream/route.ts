import { API_BASE_URL } from '@/lib/api';
import { getAccessToken } from '@/lib/session';

// Route Handler de streaming (F1-T7). Server Actions nao streamam bem, entao o
// envio de mensagem passa por aqui: le o cookie httpOnly (token nunca vai ao
// browser), faz fetch cru ao BFF e repassa o corpo SSE chunk-a-chunk. O browser
// fala com o Next; o Next fala com o apps/api — o token nunca cruza o cliente.
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface StreamBody {
  projectId?: string;
  conversationId?: string;
  content?: string;
  model?: string;
}

export async function POST(request: Request): Promise<Response> {
  let body: StreamBody;
  try {
    body = (await request.json()) as StreamBody;
  } catch {
    return Response.json({ error: 'corpo invalido' }, { status: 400 });
  }

  const { projectId, conversationId, content, model } = body;
  if (!projectId || !conversationId || !content) {
    return Response.json(
      { error: 'projectId, conversationId e content sao obrigatorios' },
      { status: 400 },
    );
  }

  const token = await getAccessToken();
  if (!token) {
    return Response.json({ error: 'nao autenticado' }, { status: 401 });
  }

  const upstream = await fetch(
    `${API_BASE_URL}/projects/${projectId}/conversations/${conversationId}/messages`,
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'text/event-stream',
      },
      body: JSON.stringify(model ? { content, model } : { content }),
      cache: 'no-store',
    },
  );

  const contentType = upstream.headers.get('content-type') ?? '';

  // Erro ANTES do stream comecar (cost cap, modelo desconhecido, 401...): o BFF
  // responde JSON, nao event-stream. Repassa status + corpo tal e qual.
  if (!upstream.ok || !contentType.includes('text/event-stream') || !upstream.body) {
    const text = await upstream.text();
    return new Response(text || '{"error":"falha no servico de IA"}', {
      status: upstream.status,
      headers: { 'content-type': upstream.headers.get('content-type') ?? 'application/json' },
    });
  }

  // Repassa o ReadableStream direto — sem bufferizar (streaming de verdade).
  return new Response(upstream.body, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    },
  });
}
