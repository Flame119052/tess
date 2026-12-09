import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { BearerConnectionTarget } from "../connection/model.ts";
import type { PreparedConnection } from "../connection/model.ts";
import {
  createTessModelDownloadController,
  preflightTessModelDownload,
  TessModelDownloadClientError,
} from "./modelDownload.ts";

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

const status = (state: string, bytesDone = 0) => ({
  modelId: "phonon-31m-ptts",
  state,
  bytesDone,
  bytesTotal: 65_051_089,
  detail: null,
  updatedAt: "2026-05-01T10:00:00.000Z",
});

const preflight = {
  modelId: "phonon-31m-ptts",
  bytesTotal: 65_051_089,
  bytesRemaining: 65_051_089,
  freeBytes: 500_000_000_000,
  marginBytes: 13_010_218,
  missingBytes: 0,
  fits: true,
};

const sseResponse = (frames: ReadonlyArray<unknown>) =>
  new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(
            frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(""),
          ),
        );
        controller.close();
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );

const flushMicrotasks = async () => {
  for (let index = 0; index < 20; index += 1) await Promise.resolve();
};

describe("Tess model download client", () => {
  it("posts the preflight request with bearer auth and decodes disk facts", async () => {
    const fetchMock = vi.fn<Fetch>(async () => Response.json(preflight));

    await expect(
      preflightTessModelDownload(prepared(bearer), "phonon-31m-ptts", fetchMock),
    ).resolves.toEqual(preflight);

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://tess.example.test/api/tess/model-downloads/preflight");
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer session-token");
    expect(JSON.parse(String(init?.body))).toEqual({ modelId: "phonon-31m-ptts" });
  });

  it("starts a download and publishes the returned status", async () => {
    const started = status("downloading");
    const fetchMock = vi.fn<Fetch>(async () => Response.json({ download: started }));
    const controller = createTessModelDownloadController({
      prepared: prepared(bearer),
      modelId: "phonon-31m-ptts",
      fetch: fetchMock,
    });
    const listener = vi.fn();
    const unsubscribe = controller.subscribe(listener);

    await expect(controller.start()).resolves.toEqual(started);
    expect(controller.getStatus()).toEqual(started);
    expect(listener).toHaveBeenCalled();
    unsubscribe();
    controller.close();
  });

  it("parses progress events from the server stream", async () => {
    const downloading = status("downloading", 20_000);
    const completed = status("completed", 65_051_089);
    const fetchMock = vi.fn<Fetch>(async (input) => {
      const url = String(input);
      if (url.endsWith("/events")) {
        return sseResponse([
          { type: "status", download: downloading },
          { type: "status", download: completed },
        ]);
      }
      return Response.json({ downloads: [downloading] });
    });
    const controller = createTessModelDownloadController({
      prepared: prepared(null),
      modelId: "phonon-31m-ptts",
      fetch: fetchMock,
    });
    const unsubscribe = controller.subscribe(() => undefined);

    await flushMicrotasks();

    expect(controller.getStatus()).toEqual(completed);
    const eventRequest = fetchMock.mock.calls.find(([url]) =>
      String(url).endsWith("/api/tess/model-downloads/events"),
    );
    expect(eventRequest?.[1]?.credentials).toBe("include");
    unsubscribe();
    controller.close();
  });

  it("posts retry and cancel controls", async () => {
    const cancelled = status("cancelled", 20_000);
    const fetchMock = vi.fn<Fetch>(async () => Response.json({ download: cancelled }));
    const controller = createTessModelDownloadController({
      prepared: prepared(bearer),
      modelId: "phonon-31m-ptts",
      fetch: fetchMock,
    });

    await expect(controller.retry()).resolves.toEqual(cancelled);
    await expect(controller.cancel()).resolves.toEqual(cancelled);

    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
      modelId: "phonon-31m-ptts",
      action: "retry",
    });
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toEqual({
      modelId: "phonon-31m-ptts",
      action: "cancel",
    });
    controller.close();
  });

  it("surfaces the server's disk-space refusal", async () => {
    const fetchMock = vi.fn<Fetch>(
      async () =>
        new Response(JSON.stringify({ error: "Not enough space: Tess needs 2.0 more GB." }), {
          status: 507,
          headers: { "content-type": "application/json" },
        }),
    );

    const failure = await preflightTessModelDownload(
      prepared(bearer),
      "phonon-31m-ptts",
      fetchMock,
    ).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(TessModelDownloadClientError);
    expect((failure as TessModelDownloadClientError).code).toBe("rejected");
    expect((failure as TessModelDownloadClientError).status).toBe(507);
    expect((failure as TessModelDownloadClientError).message).toContain("Not enough space");
  });
});
