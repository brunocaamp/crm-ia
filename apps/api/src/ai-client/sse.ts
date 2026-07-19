// Parser de SSE minimo para o wire format do AI Gateway (F1-T1): frames
// "data: <json>\n\n", terminando em "data: [DONE]\n\n". Frames podem chegar
// partidos entre chunks TCP — por isso o buffer acumula ate achar "\n\n".
export async function* parseSseStream(
  stream: NodeJS.ReadableStream,
): AsyncGenerator<unknown> {
  let buffer = '';
  for await (const chunk of stream) {
    buffer += (chunk as Buffer).toString('utf8');
    let separatorIndex = buffer.indexOf('\n\n');
    while (separatorIndex !== -1) {
      const frame = buffer.slice(0, separatorIndex);
      buffer = buffer.slice(separatorIndex + 2);
      const data = frame
        .split('\n')
        .find((line) => line.startsWith('data:'))
        ?.slice('data:'.length)
        .trim();
      if (data && data !== '[DONE]') {
        yield JSON.parse(data);
      }
      separatorIndex = buffer.indexOf('\n\n');
    }
  }
}

export async function streamToString(
  stream: NodeJS.ReadableStream,
): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}
