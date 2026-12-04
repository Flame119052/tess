const OPEN_TAG = "<speak-direction>";
const CLOSE_TAG = "</speak-direction>";
const MAX_CONTROL_CHARS = 360;

export interface SpeechDirectionChunk {
  readonly visibleText: string;
  readonly direction?: string;
}

/** Incrementally removes one leading speak-direction control block from model output. */
export class TessSpeechDirectionExtractor {
  private pending = "";
  private decided = false;
  private directionEmitted = false;

  push(text: string): SpeechDirectionChunk {
    if (this.decided) return { visibleText: text };
    this.pending += text;

    const trimmedStart = this.pending.trimStart();
    if (!OPEN_TAG.startsWith(trimmedStart) && !trimmedStart.startsWith(OPEN_TAG)) {
      this.decided = true;
      const visibleText = this.pending;
      this.pending = "";
      return { visibleText };
    }

    if (!trimmedStart.startsWith(OPEN_TAG)) {
      if (this.pending.length > MAX_CONTROL_CHARS) return this.flushAsVisible();
      return { visibleText: "" };
    }

    const closeIndex = trimmedStart.indexOf(CLOSE_TAG);
    if (closeIndex < 0) {
      if (trimmedStart.length > MAX_CONTROL_CHARS) return this.flushAsVisible();
      return { visibleText: "" };
    }

    const rawDirection = trimmedStart.slice(OPEN_TAG.length, closeIndex).trim();
    const remainder = trimmedStart.slice(closeIndex + CLOSE_TAG.length);
    this.decided = true;
    this.pending = "";
    if (rawDirection.length === 0 || rawDirection.length > 280) {
      return { visibleText: remainder };
    }
    this.directionEmitted = true;
    return { visibleText: remainder, direction: rawDirection };
  }

  flush(): SpeechDirectionChunk {
    if (!this.decided && this.pending.length > 0) return this.flushAsVisible();
    return { visibleText: "" };
  }

  get sawDirection(): boolean {
    return this.directionEmitted;
  }

  private flushAsVisible(): SpeechDirectionChunk {
    const visibleText = this.pending;
    this.pending = "";
    this.decided = true;
    return { visibleText };
  }
}
