// oxlint-disable effecttsgo/node-builtin-import -- adapter tests create real temporary runtime shim files.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { ttsOutputTierRegistryEntry } from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { synthesizeRegisteredTierTts } from "./ttsRuntimeAdapters.ts";

const cloudTier = ttsOutputTierRegistryEntry("cloud-expressive")!;
const highTier = ttsOutputTierRegistryEntry("local-high")!;
const settings = {
  cloudSpeechCredentials: {
    openai: "",
    xai: "",
    openrouter: "",
    elevenlabs: "",
    eleven: "eleven-key",
    cartesia: "cartesia-key",
    inworld: "",
  },
};

const jsonBody = (call: unknown) => JSON.parse((call as [string, { body: string }])[1].body);

const envBackup = new Map<string, string | undefined>();
const setEnv = (name: string, value: string | undefined) => {
  if (!envBackup.has(name)) envBackup.set(name, process.env[name]);
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
};

afterEach(() => {
  for (const [name, value] of envBackup) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  envBackup.clear();
});

describe("ttsRuntimeAdapters", () => {
  it("uses the first registered cloud provider with its registry endpoint, model, voice, and direction controls", async () => {
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const fetchImpl = vi.fn(async () => new Response(bytes, { status: 200 })) as typeof fetch;

    const audio = await synthesizeRegisteredTierTts({
      tier: cloudTier,
      settings,
      text: "Tess is here.",
      rate: 1.1,
      direction: "warm",
      signal: new AbortController().signal,
      hasLocalRuntimeFallback: false,
      fetchImpl,
    });

    expect(audio).toEqual(bytes);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0]! as [
      string,
      { headers: Record<string, string> },
    ];
    expect(url).toBe(
      "https://api.elevenlabs.io/v1/text-to-speech/pNInz6obpgDQGcFmaJgB/stream?output_format=mp3_44100_128",
    );
    expect(init.headers["xi-api-key"]).toBe("eleven-key");
    expect(
      jsonBody((fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0]),
    ).toMatchObject({
      text: "Tess is here.",
      model_id: "eleven_v4_turbo",
    });
  });

  it("falls through the cloud candidate registry when the first provider fails", async () => {
    const cartesiaBytes = new Uint8Array([9, 8, 7]);
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response("busy", { status: 500 }))
      .mockResolvedValueOnce(
        new Response(cartesiaBytes, { status: 200 }),
      ) as unknown as typeof fetch;

    const audio = await synthesizeRegisteredTierTts({
      tier: cloudTier,
      settings,
      text: "Hold on.",
      rate: 1.2,
      direction: "urgent",
      signal: new AbortController().signal,
      hasLocalRuntimeFallback: false,
      fetchImpl,
    });

    expect(audio).toEqual(cartesiaBytes);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const second = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[1]!;
    expect(second[0]).toBe("https://api.cartesia.ai/tts/bytes");
    expect(jsonBody(second)).toMatchObject({
      model_id: "sonic-3.6",
      transcript: "Hold on.",
      generation_config: { speed: 1.2, emotion: "determined" },
    });
  });

  it("explains when a no-local-fallback tier has no configured credential", async () => {
    await expect(
      synthesizeRegisteredTierTts({
        tier: cloudTier,
        settings: {
          cloudSpeechCredentials: {
            openai: "",
            xai: "",
            openrouter: "",
            elevenlabs: "",
            eleven: "",
            cartesia: "",
            inworld: "",
          },
        },
        text: "Hello.",
        rate: 1,
        signal: new AbortController().signal,
        hasLocalRuntimeFallback: false,
        fetchImpl: vi.fn() as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/no configured runtime candidate.*credentials are not configured/);
  });

  it("runs an external local runtime through the stable stdin-to-stdout adapter contract", async () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-tts-runtime-"));
    const command = NodePath.join(root, "orpheus-shim");
    const modelPath = NodePath.join(root, "orpheus.gguf");
    NodeFS.writeFileSync(modelPath, "model");
    NodeFS.writeFileSync(command, "#!/bin/sh\ncat >/dev/null\nprintf orpheus-audio\n", {
      mode: 0o755,
    });
    setEnv("T3_TESS_ORPHEUS_COMMAND", command);
    setEnv("T3_TESS_ORPHEUS_MODEL", modelPath);

    const audio = await synthesizeRegisteredTierTts({
      tier: highTier,
      settings,
      text: "Local expressive speech.",
      rate: 1,
      direction: "focused",
      signal: new AbortController().signal,
      hasLocalRuntimeFallback: false,
    });

    expect(Buffer.from(audio ?? []).toString("utf8")).toBe("orpheus-audio");
    NodeFS.rmSync(root, { recursive: true, force: true });
  });
});
