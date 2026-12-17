import type { SelectedFields } from "@t3tools/provider-core/server/usage";

const TAB = 0x09;
const LF = 0x0a;
const CR = 0x0d;
const SPACE = 0x20;
const QUOTE = 0x22;
const COMMA = 0x2c;
const COLON = 0x3a;
const LBRACKET = 0x5b;
const BACKSLASH = 0x5c;
const RBRACKET = 0x5d;
const LBRACE = 0x7b;
const RBRACE = 0x7d;

const MODE_ROOT_WS = 0;
const MODE_OBJ_START_OR_KEY = 1;
const MODE_OBJ_EXPECT_KEY = 2;
const MODE_OBJ_KEY_STR = 3;
const MODE_OBJ_AFTER_KEY = 4;
const MODE_OBJ_BEFORE_VAL = 5;
const MODE_OBJ_AFTER_VAL = 6;
const MODE_SKIP_STRING = 7;
const MODE_SKIP_CONTAINER = 8;
const MODE_SKIP_PRIMITIVE = 9;
const MODE_CAPTURE_STRING = 10;
const MODE_CAPTURE_CONTAINER = 11;
const MODE_CAPTURE_PRIMITIVE = 12;
const MODE_DONE = 13;
const MODE_ERROR = 14;

type StreamMode = number;

interface StreamObjectFrame {
  readonly fields: SelectedFields;
  readonly out: Record<string, unknown>;
  key: string | null;
}

function isWs(byte: number): boolean {
  return byte === SPACE || byte === TAB || byte === LF || byte === CR;
}

function isPrimitiveTerminator(byte: number): boolean {
  return isWs(byte) || byte === COMMA || byte === RBRACE || byte === RBRACKET;
}

function decodeJsonKey(buf: Buffer, start: number, end: number): string | null {
  const backslash = buf.indexOf(BACKSLASH, start + 1);
  if (backslash === -1 || backslash >= end - 1) {
    return buf.toString("utf8", start + 1, end - 1);
  }
  try {
    return JSON.parse(buf.toString("utf8", start, end)) as string;
  } catch {
    return null;
  }
}

/**
 * Streaming byte-level selective JSON projector for multi-megabyte JSONL lines.
 * Skips unselected strings with `Buffer.indexOf` in O(1) memory and captures only selected subtrees.
 */
export function createStreamingJsonProjector(rootFields: SelectedFields) {
  let mode: StreamMode = MODE_ROOT_WS;
  const stack: StreamObjectFrame[] = [];
  let rootValue: unknown = undefined;

  let stringEscaped = false;
  let containerDepth = 0;
  let containerInString = false;
  let containerEscaped = false;
  let captureChunks: Buffer[] = [];
  let captureBytes = 0;
  let captureTarget: "key" | "value" = "value";

  const pushCapture = (slice: Buffer) => {
    if (slice.length === 0) return;
    // Copy slice because readChunks reuses the underlying read buffer between chunks.
    captureChunks.push(Buffer.from(slice));
    captureBytes += slice.length;
  };

  const takeCaptureBuffer = (): Buffer => {
    const combined =
      captureChunks.length === 1 ? captureChunks[0]! : Buffer.concat(captureChunks, captureBytes);
    captureChunks = [];
    captureBytes = 0;
    return combined;
  };

  const finishValue = () => {
    mode = stack.length === 0 ? MODE_DONE : MODE_OBJ_AFTER_VAL;
  };

  const commitCapturedValue = (): boolean => {
    const raw = takeCaptureBuffer();
    const frame = stack[stack.length - 1];
    if (frame === undefined || frame.key === null) return false;
    try {
      frame.out[frame.key] = JSON.parse(raw.toString("utf8"));
      frame.key = null;
      return true;
    } catch {
      return false;
    }
  };

  const commitCapturedKey = (): boolean => {
    const raw = takeCaptureBuffer();
    const frame = stack[stack.length - 1];
    if (frame === undefined) return false;
    const key = decodeJsonKey(raw, 0, raw.length);
    if (key === null) return false;
    frame.key = key;
    return true;
  };

  const scanStringChunk = (chunk: Buffer, start: number, capture: boolean): number => {
    let pos = start;
    const len = chunk.length;
    if (stringEscaped) {
      if (pos >= len) return -1;
      stringEscaped = false;
      pos += 1;
    }
    while (pos < len) {
      const quote = chunk.indexOf(QUOTE, pos);
      if (quote === -1) {
        let backslashes = 0;
        for (let k = len - 1; k >= pos && chunk[k] === BACKSLASH; k -= 1) {
          backslashes += 1;
        }
        stringEscaped = (backslashes & 1) === 1;
        if (capture) pushCapture(chunk.subarray(start, len));
        return -1;
      }
      let backslashes = 0;
      for (let k = quote - 1; k >= pos && chunk[k] === BACKSLASH; k -= 1) {
        backslashes += 1;
      }
      if ((backslashes & 1) === 0) {
        if (capture) pushCapture(chunk.subarray(start, quote + 1));
        return quote + 1;
      }
      pos = quote + 1;
    }
    if (capture) pushCapture(chunk.subarray(start, len));
    return -1;
  };

  const scanContainerChunk = (chunk: Buffer, start: number, capture: boolean): number => {
    let pos = start;
    const len = chunk.length;
    while (pos < len) {
      if (containerInString) {
        if (containerEscaped) {
          containerEscaped = false;
          pos += 1;
          continue;
        }
        const quote = chunk.indexOf(QUOTE, pos);
        if (quote === -1) {
          let backslashes = 0;
          for (let k = len - 1; k >= pos && chunk[k] === BACKSLASH; k -= 1) {
            backslashes += 1;
          }
          containerEscaped = (backslashes & 1) === 1;
          if (capture) pushCapture(chunk.subarray(start, len));
          return -1;
        }
        let backslashes = 0;
        for (let k = quote - 1; k >= pos && chunk[k] === BACKSLASH; k -= 1) {
          backslashes += 1;
        }
        if ((backslashes & 1) === 0) {
          containerInString = false;
        }
        pos = quote + 1;
        continue;
      }

      const byte = chunk[pos]!;
      if (byte === QUOTE) {
        containerInString = true;
        containerEscaped = false;
        pos += 1;
        continue;
      }
      if (byte === LBRACE || byte === LBRACKET) {
        containerDepth += 1;
      } else if (byte === RBRACE || byte === RBRACKET) {
        containerDepth -= 1;
        if (containerDepth === 0) {
          if (capture) pushCapture(chunk.subarray(start, pos + 1));
          return pos + 1;
        }
      }
      pos += 1;
    }
    if (capture) pushCapture(chunk.subarray(start, len));
    return -1;
  };

  const write = (chunk: Buffer): void => {
    if (mode === MODE_ERROR) return;
    let pos = 0;
    const len = chunk.length;

    while (pos < len) {
      switch (mode) {
        case MODE_ROOT_WS: {
          while (pos < len && isWs(chunk[pos]!)) pos += 1;
          if (pos >= len) return;
          if (chunk[pos] !== LBRACE) {
            mode = MODE_ERROR;
            return;
          }
          const out: Record<string, unknown> = {};
          rootValue = out;
          stack.push({ fields: rootFields, out, key: null });
          mode = MODE_OBJ_START_OR_KEY;
          pos += 1;
          break;
        }
        case MODE_OBJ_START_OR_KEY: {
          while (pos < len && isWs(chunk[pos]!)) pos += 1;
          if (pos >= len) return;
          const byte = chunk[pos]!;
          if (byte === RBRACE) {
            stack.pop();
            pos += 1;
            finishValue();
            break;
          }
          if (byte !== QUOTE) {
            mode = MODE_ERROR;
            return;
          }
          captureChunks = [];
          captureBytes = 0;
          captureTarget = "key";
          stringEscaped = false;
          pushCapture(chunk.subarray(pos, pos + 1));
          pos += 1;
          mode = MODE_OBJ_KEY_STR;
          break;
        }
        case MODE_OBJ_EXPECT_KEY: {
          while (pos < len && isWs(chunk[pos]!)) pos += 1;
          if (pos >= len) return;
          if (chunk[pos] !== QUOTE) {
            mode = MODE_ERROR;
            return;
          }
          captureChunks = [];
          captureBytes = 0;
          captureTarget = "key";
          stringEscaped = false;
          pushCapture(chunk.subarray(pos, pos + 1));
          pos += 1;
          mode = MODE_OBJ_KEY_STR;
          break;
        }
        case MODE_OBJ_KEY_STR: {
          const next = scanStringChunk(chunk, pos, true);
          if (next === -1) return;
          pos = next;
          if (!commitCapturedKey()) {
            mode = MODE_ERROR;
            return;
          }
          mode = MODE_OBJ_AFTER_KEY;
          break;
        }
        case MODE_OBJ_AFTER_KEY: {
          while (pos < len && isWs(chunk[pos]!)) pos += 1;
          if (pos >= len) return;
          if (chunk[pos] !== COLON) {
            mode = MODE_ERROR;
            return;
          }
          pos += 1;
          mode = MODE_OBJ_BEFORE_VAL;
          break;
        }
        case MODE_OBJ_BEFORE_VAL: {
          while (pos < len && isWs(chunk[pos]!)) pos += 1;
          if (pos >= len) return;
          const frame = stack[stack.length - 1]!;
          const key = frame.key!;
          const selection = Object.hasOwn(frame.fields, key) ? frame.fields[key] : undefined;
          const byte = chunk[pos]!;
          if (selection === undefined) {
            frame.key = null;
            if (byte === QUOTE) {
              stringEscaped = false;
              pos += 1;
              mode = MODE_SKIP_STRING;
            } else if (byte === LBRACE || byte === LBRACKET) {
              containerDepth = 1;
              containerInString = false;
              containerEscaped = false;
              pos += 1;
              mode = MODE_SKIP_CONTAINER;
            } else {
              mode = MODE_SKIP_PRIMITIVE;
            }
          } else if (selection !== true && byte === LBRACE) {
            const nestedOut: Record<string, unknown> = {};
            frame.out[key] = nestedOut;
            frame.key = null;
            stack.push({ fields: selection, out: nestedOut, key: null });
            pos += 1;
            mode = MODE_OBJ_START_OR_KEY;
          } else {
            captureChunks = [];
            captureBytes = 0;
            captureTarget = "value";
            if (byte === QUOTE) {
              stringEscaped = false;
              pushCapture(chunk.subarray(pos, pos + 1));
              pos += 1;
              mode = MODE_CAPTURE_STRING;
            } else if (byte === LBRACE || byte === LBRACKET) {
              containerDepth = 1;
              containerInString = false;
              containerEscaped = false;
              pushCapture(chunk.subarray(pos, pos + 1));
              pos += 1;
              mode = MODE_CAPTURE_CONTAINER;
            } else {
              mode = MODE_CAPTURE_PRIMITIVE;
            }
          }
          break;
        }
        case MODE_OBJ_AFTER_VAL: {
          while (pos < len && isWs(chunk[pos]!)) pos += 1;
          if (pos >= len) return;
          const byte = chunk[pos]!;
          if (byte === COMMA) {
            pos += 1;
            mode = MODE_OBJ_EXPECT_KEY;
            break;
          }
          if (byte === RBRACE) {
            stack.pop();
            pos += 1;
            finishValue();
            break;
          }
          mode = MODE_ERROR;
          return;
        }
        case MODE_SKIP_STRING: {
          const next = scanStringChunk(chunk, pos, false);
          if (next === -1) return;
          pos = next;
          finishValue();
          break;
        }
        case MODE_SKIP_CONTAINER: {
          const next = scanContainerChunk(chunk, pos, false);
          if (next === -1) return;
          pos = next;
          finishValue();
          break;
        }
        case MODE_SKIP_PRIMITIVE: {
          while (pos < len && !isPrimitiveTerminator(chunk[pos]!)) pos += 1;
          if (pos >= len) return;
          finishValue();
          break;
        }
        case MODE_CAPTURE_STRING: {
          const next = scanStringChunk(chunk, pos, true);
          if (next === -1) return;
          pos = next;
          if (captureTarget !== "value" || !commitCapturedValue()) {
            mode = MODE_ERROR;
            return;
          }
          finishValue();
          break;
        }
        case MODE_CAPTURE_CONTAINER: {
          const next = scanContainerChunk(chunk, pos, true);
          if (next === -1) return;
          pos = next;
          if (!commitCapturedValue()) {
            mode = MODE_ERROR;
            return;
          }
          finishValue();
          break;
        }
        case MODE_CAPTURE_PRIMITIVE: {
          const start = pos;
          while (pos < len && !isPrimitiveTerminator(chunk[pos]!)) pos += 1;
          pushCapture(chunk.subarray(start, pos));
          if (pos >= len) return;
          if (!commitCapturedValue()) {
            mode = MODE_ERROR;
            return;
          }
          finishValue();
          break;
        }
        case MODE_DONE: {
          while (pos < len && isWs(chunk[pos]!)) pos += 1;
          if (pos < len) {
            mode = MODE_ERROR;
            return;
          }
          break;
        }
        case MODE_ERROR:
          return;
      }
    }
  };

  const finish = (): unknown => {
    if (mode === MODE_DONE && stack.length === 0) return rootValue;
    return undefined;
  };

  return { write, finish };
}
