// Parser de SSE do lado do cliente (F1-T7). Le o corpo (ReadableStream) que o
// Route Handler repassa do BFF e classifica cada evento `data: ...` em:
//  - delta:        token(s) do assistente (choices[].delta.content) + model/provider
//  - persisted:    o BFF gravou a mensagem do assistente (id definitivo)
//  - persist_failed: falhou ao gravar (a resposta ja foi exibida, best-effort)
//  - error:        o gateway emitiu um chunk de erro sanitizado (cost cap etc.)
// Conteudo de terceiros nunca e comando — aqui so extraimos texto para exibir.

export type StreamEvent =
  | { type: 'delta'; content: string; model?: string; provider?: string }
  | { type: 'persisted'; messageId: string }
  | { type: 'persist_failed' }
  | { type: 'error'; message: string };

interface GatewayDelta {
  choices?: Array<{ delta?: { content?: string } }>;
  model?: string;
  provider?: string;
  event?: string;
  messageId?: string;
  error?: { message?: string };
}

// Classifica o JSON de UM evento `data:`. Retorna null para eventos sem conteudo
// util (ex.: chunk so com role, sem texto). `[DONE]` e tratado por readSseStream.
export function parseEventData(raw: string): StreamEvent | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '[DONE]') {
    return null;
  }
  let parsed: GatewayDelta;
  try {
    parsed = JSON.parse(trimmed) as GatewayDelta;
  } catch {
    return null;
  }

  if (parsed.error) {
    return { type: 'error', message: parsed.error.message ?? 'erro do servico de IA' };
  }
  if (parsed.event === 'message.persisted' && parsed.messageId) {
    return { type: 'persisted', messageId: parsed.messageId };
  }
  if (parsed.event === 'message.persist_failed') {
    return { type: 'persist_failed' };
  }
  const content = parsed.choices?.[0]?.delta?.content;
  if (typeof content === 'string' && content.length > 0) {
    return { type: 'delta', content, model: parsed.model, provider: parsed.provider };
  }
  return null;
}

// Extrai os payloads `data:` de um bloco SSE (linhas separadas por \n),
// concatenando multiplas linhas `data:` do mesmo evento (spec SSE).
function dataFromBlock(block: string): string | null {
  const lines = block.split('\n');
  const dataLines = lines
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(line.startsWith('data: ') ? 6 : 5));
  return dataLines.length > 0 ? dataLines.join('\n') : null;
}

// Consome o stream ate o fim, emitindo StreamEvent na ordem. Robusto a chunks
// de rede quebrados no meio de um evento (buffer ate o proximo \n\n).
export async function* readSseStream(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<StreamEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      buffer += decoder.decode(value, { stream: true });

      let separator = buffer.indexOf('\n\n');
      while (separator !== -1) {
        const block = buffer.slice(0, separator);
        buffer = buffer.slice(separator + 2);
        const data = dataFromBlock(block);
        if (data !== null) {
          const event = parseEventData(data);
          if (event) {
            yield event;
          }
        }
        separator = buffer.indexOf('\n\n');
      }
    }
    // Flush de um ultimo evento sem \n\n final.
    const data = dataFromBlock(buffer);
    if (data !== null) {
      const event = parseEventData(data);
      if (event) {
        yield event;
      }
    }
  } finally {
    reader.releaseLock();
  }
}
