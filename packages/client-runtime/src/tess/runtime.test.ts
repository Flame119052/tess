import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { BearerConnectionTarget } from "../connection/model.ts";
import type { PreparedConnection } from "../connection/model.ts";
import { getTessRuntimeStatus, streamTessRuntimeTurn, TessRuntimeClientError } from "./runtime.ts";

type Fetch = typeof globalThis.fetch;

const target = new BearerConnectionTarget({
  environmentId: EnvironmentId.make("tess-local"),
  label: "This machine",
  connectionId: "local",
});

const prepared = (
  httpAuthorization: PreparedConnection["httpAuthorization"],
): PreparedConnection => ({
  environmentId: target.environmentId,
  label: target.label,
  target,
  httpBaseUrl: "https://tess.example.test",
  socketUrl: "wss://tess.example.test/ws",
  httpAuthorization,
});

const bearer = { _tag: "Bearer" as const, token: "session-token" };

const sseResponse = (frames: ReadonlyArray<unknown>, options?: { readonly holdOpen?: boolean }) => {
  const body = new TextEncoder().encode(
    frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(""),
  );
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(body);
      if (options?.holdOpen !== true) controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
};

const collect = async (events: AsyncIterable<{ readonly type: string }>) => {
  const seen: Array<{ readonly type: string }> = [];
  for await (const event of events) seen.push(event);
  return seen;
};

describe("Tess runtime client", () => {
  it("posts a turn with the session's bearer and reads its events", async () => {
    const fetchMock = vi.fn<Fetch>(async () =>
      sseResponse([
        { type: "sentence", turnId: "turn-1", index: 0, text: "It is 3:15 PM." },
        {
          type: "done",
          turnId: "turn-1",
          text: "It is 3:15 PM.",
          model: "test-model",
          outcome: "completed",
          metrics: {
            startedAt: "2026-05-01T10:00:00.000Z",
            firstTokenMs: 40,
            firstSentenceMs: 90,
            totalMs: 120,
          },
        },
      ]),
    );

    const turn = await streamTessRuntimeTurn({
      prepared: prepared(bearer),
      request: { input: "What time is it?" },
      fetch: fetchMock,
    });
    const events = await collect(turn.events);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://tess.example.test/api/tess/runtime/turn");
    expect(init).toMatchObject({
      method: "POST",
      headers: expect.objectContaining({ authorization: "Bearer session-token" }),
      body: JSON.stringify({ input: "What time is it?" }),
    });
    expect(events.map((event) => event.type)).toEqual(["sentence", "done"]);
  });

  it("sends credentials instead of a header when the client signs in with a cookie", async () => {
    const fetchMock = vi.fn<Fetch>(async () => sseResponse([]));
    await streamTessRuntimeTurn({
      prepared: prepared(null),
      request: { input: "Hi" },
      fetch: fetchMock,
    });
    expect(fetchMock.mock.calls[0]![1]).toMatchObject({ credentials: "include" });
  });

  it("declines a DPoP session, so the caller keeps its thread", async () => {
    await expect(
      streamTessRuntimeTurn({
        prepared: prepared({
          _tag: "Dpop",
          accessToken: "access",
        } as PreparedConnection["httpAuthorization"]),
        request: { input: "Hi" },
        fetch: vi.fn<Fetch>(),
      }),
    ).rejects.toMatchObject({ code: "unsupported_authorization" });
  });

  it("reports a refused turn with its status", async () => {
    const failure = await streamTessRuntimeTurn({
      prepared: prepared(bearer),
      request: { input: "Hi" },
      fetch: vi.fn<Fetch>(
        async () => new Response(JSON.stringify({ error: "disabled" }), { status: 409 }),
      ),
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(TessRuntimeClientError);
    expect(failure).toMatchObject({ code: "rejected", status: 409 });
  });

  it("stops reading a stream the caller abandons, ending its events", async () => {
    const fetchMock = vi.fn<Fetch>(async () =>
      sseResponse([{ type: "sentence", turnId: "turn-1", index: 0, text: "Starting." }], {
        holdOpen: true,
      }),
    );
    const turn = await streamTessRuntimeTurn({
      prepared: prepared(bearer),
      request: { input: "Tell me everything" },
      fetch: fetchMock,
    });

    const seen: string[] = [];
    const reading = (async () => {
      for await (const event of turn.events) {
        seen.push(event.type);
        turn.abort();
      }
    })();
    await reading;

    expect(seen).toEqual(["sentence"]);
  });

  it("reads the runtime's status as JSON", async () => {
    const status = {
      enabled: true,
      configured: true,
      providerMode: "openai-compatible",
      model: "test-model",
      fastModel: "test-fast-model",
      activeTurnId: null,
      messageCount: 0,
      toolNames: [],
      pendingConfirmations: [],
    };
    const fetchMock = vi.fn<Fetch>(async () => Response.json(status));

    await expect(getTessRuntimeStatus(prepared(bearer), fetchMock)).resolves.toEqual(status);
    expect(fetchMock.mock.calls[0]![0]).toBe("https://tess.example.test/api/tess/runtime/status");
  });
});
