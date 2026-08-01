import { API_BASE_URL } from '@/lib/api';
import { getAccessToken } from '@/lib/session';

// Route Handler de realtime do Kanban (F3-T2). O EventSource do browser faz um
// GET aqui (same-origin, cookie httpOnly enviado automaticamente); este handler
// le o cookie server-side, abre o SSE upstream em GET /kanban/stream do BFF com o
// Bearer e repassa o ReadableStream. Mesmo modelo do /ia/stream (F1-T7): o token
// nunca cruza o cliente; o browser fala com o Next, o Next fala com o apps/api.
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(): Promise<Response> {
  const token = await getAccessToken();
  if (!token) {
    return Response.json({ error: 'nao autenticado' }, { status: 401 });
  }

  const upstream = await fetch(`${API_BASE_URL}/kanban/stream`, {
    method: 'GET',
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'text/event-stream',
    },
    cache: 'no-store',
  });

  const contentType = upstream.headers.get('content-type') ?? '';
  if (!upstream.ok || !contentType.includes('text/event-stream') || !upstream.body) {
    const text = await upstream.text();
    return new Response(text || '{"error":"falha no stream de realtime"}', {
      status: upstream.status,
      headers: { 'content-type': upstream.headers.get('content-type') ?? 'application/json' },
    });
  }

  // Repassa o stream cru, sem bufferizar.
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
