export interface VoiceEraseCall {
  readonly subject?: string;
  /** Epoch seconds, matching the voice storage budget's clock. */
  readonly since?: number;
  /** Epoch seconds, matching the voice storage budget's clock. */
  readonly until?: number;
}

/** The kernel-facing voice erasure port. Implementations are best-effort and never keep text. */
export interface VoiceEraseTransport {
  erase(call: VoiceEraseCall): void | Promise<void>;
}

export class NoopVoiceEraseTransport implements VoiceEraseTransport {
  erase(_call: VoiceEraseCall): void {}
}

/** RPC stub for a voice-side receiver that accepts POST /erase with the VoiceEraseCall JSON body. */
export class HttpVoiceEraseTransport implements VoiceEraseTransport {
  readonly #url: string;
  readonly #fetch: typeof globalThis.fetch;

  constructor(url: string, fetchFn: typeof globalThis.fetch = globalThis.fetch) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error("The voice erase transport needs a valid URL.");
    }
    const loopback = ["localhost", "127.0.0.1", "::1", "[::1]"].includes(parsed.hostname);
    if (!loopback || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
      throw new Error("The voice erase receiver must be a loopback HTTP endpoint.");
    }
    this.#url = parsed.toString();
    this.#fetch = fetchFn;
  }

  erase(call: VoiceEraseCall): void {
    void this.#fetch(this.#url, {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(call),
    }).catch(() => undefined);
  }
}
