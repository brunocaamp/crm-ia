import { describe, expect, it } from 'vitest';

import { parseEventData, readSseStream, type StreamEvent } from './sse-parse';

// Constroi um ReadableStream a partir de pedacos de texto (simula os chunks de
// rede que o Route Handler repassa). Os pedacos podem quebrar um evento no meio.
function streamOf(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
}

async function collect(stream: ReadableStream<Uint8Array>): Promise<StreamEvent[]> {
  const events: StreamEvent[] = [];
  for await (const event of readSseStream(stream)) {
    events.push(event);
  }
  return events;
}

describe('parseEventData', () => {
  it('classifies a gateway delta chunk', () => {
    const raw = JSON.stringify({
      model: 'gpt-4o',
      provider: 'openai',
      choices: [{ delta: { content: 'Ola' } }],
    });
    expect(parseEventData(raw)).toEqual({
      type: 'delta',
      content: 'Ola',
      model: 'gpt-4o',
      provider: 'openai',
    });
  });

  it('ignores [DONE] and empty payloads', () => {
    expect(parseEventData('[DONE]')).toBeNull();
    expect(parseEventData('')).toBeNull();
    expect(parseEventData(JSON.stringify({ choices: [{ delta: {} }] }))).toBeNull();
  });

  it('classifies the persisted control event', () => {
    const raw = JSON.stringify({ event: 'message.persisted', messageId: 'm1' });
    expect(parseEventData(raw)).toEqual({ type: 'persisted', messageId: 'm1' });
  });

  it('classifies an error chunk', () => {
    const raw = JSON.stringify({ error: { message: 'cost cap exceeded' } });
    expect(parseEventData(raw)).toEqual({ type: 'error', message: 'cost cap exceeded' });
  });
});

describe('readSseStream', () => {
  it('parses a full SSE conversation into ordered events', async () => {
    const events = await collect(
      streamOf([
        `data: ${JSON.stringify({ model: 'gpt-4o', provider: 'openai', choices: [{ delta: { content: 'Oi' } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ delta: { content: ', mundo' } }] })}\n\n`,
        `data: ${JSON.stringify({ event: 'message.persisted', messageId: 'm9', conversationId: 'c1' })}\n\n`,
        'data: [DONE]\n\n',
      ]),
    );
    expect(events).toEqual([
      { type: 'delta', content: 'Oi', model: 'gpt-4o', provider: 'openai' },
      { type: 'delta', content: ', mundo', model: undefined, provider: undefined },
      { type: 'persisted', messageId: 'm9' },
    ]);
  });

  it('reassembles events split across network chunks', async () => {
    const full = `data: ${JSON.stringify({ choices: [{ delta: { content: 'token' } }] })}\n\n`;
    const mid = Math.floor(full.length / 2);
    const events = await collect(streamOf([full.slice(0, mid), full.slice(mid)]));
    expect(events).toEqual([
      { type: 'delta', content: 'token', model: undefined, provider: undefined },
    ]);
  });
});
