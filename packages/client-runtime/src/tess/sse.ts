/**
 * Server-sent events from the Tess runtime are `data:` frames with optional blank-line separators
 * and heartbeat comments. The parser is text-in, payload-out so it can be tested without a socket.
 */
export interface TessSseParser {
  readonly push: (chunk: string) => ReadonlyArray<string>;
  readonly flush: () => ReadonlyArray<string>;
}

export function createTessSseParser(): TessSseParser {
  let buffer = "";
  let data: string[] = [];

  const dispatch = (): ReadonlyArray<string> => {
    if (data.length === 0) return [];
    const payload = data.join("\n");
    data = [];
    return [payload];
  };

  const push = (chunk: string): ReadonlyArray<string> => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    // The trailing piece is an incomplete line until the next chunk closes it.
    buffer = lines.pop() ?? "";
    const payloads: string[] = [];
    for (const line of lines) {
      if (line.length === 0) {
        payloads.push(...dispatch());
        continue;
      }
      // Comments carry the heartbeat that keeps proxies from closing an idle stream.
      if (line.startsWith(":")) continue;
      if (line.startsWith("data:")) {
        data.push(line.slice(5).trimStart());
      }
    }
    return payloads;
  };

  const flush = (): ReadonlyArray<string> => {
    const payloads = [...dispatch()];
    if (buffer.length > 0) {
      const line = buffer;
      buffer = "";
      if (line.startsWith("data:")) {
        data.push(line.slice(5).trimStart());
        payloads.push(...dispatch());
      }
    }
    return payloads;
  };

  return { push, flush };
}
