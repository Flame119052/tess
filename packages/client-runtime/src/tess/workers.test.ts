import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { BearerConnectionTarget } from "../connection/model.ts";
import type { PreparedConnection } from "../connection/model.ts";
import {
  getTessWorkersState,
  refreshTessWorkers,
  requestPinsSessionOpen,
  stopTessWorker,
  streamTessWorkerEvents,
  TessWorkerClientError,
} from "./index.ts";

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

const worker = {
  worker: "worker-1",
  environmentId: null,
  machine: "imac",
  threadId: "thread-1",
  projectId: "project-1",
  project: "t3code",
  phase: "running" as const,
  title: "Fix the flaky test",
  startedByTess: true,
  summary: null,
  blocker: null,
  filesChanged: [],
  link: null,
  startedAt: "2026-05-01T10:00:00.000Z",
  updatedAt: "2026-05-01T10:01:00.000Z",
};

const state = {
  workers: [worker],
  unreachableMachines: [],
  pendingAnnouncements: [],
};

const sseResponse = (frames: ReadonlyArray<unknown>) => {
  const body = new TextEncoder().encode(
    frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(""),
  );
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(body);
        controller.close();
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
};

describe("Tess worker client", () => {
  it("reads worker state with the session bearer", async () => {
    const fetchMock = vi.fn<Fetch>(async () => Response.json(state));

    await expect(getTessWorkersState(prepared(bearer), fetchMock)).resolves.toEqual(state);

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://tess.example.test/api/tess/workers");
    expect(init?.method).toBe("GET");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer session-token");
  });

  it("refreshes workers through the reverse-polling route", async () => {
    const fetchMock = vi.fn<Fetch>(async () => Response.json(state));

    await expect(refreshTessWorkers(prepared(null), fetchMock)).resolves.toEqual(state);

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://tess.example.test/api/tess/workers/refresh");
    expect(init?.method).toBe("POST");
    expect(init?.credentials).toBe("include");
  });

  it("stops a worker through its reverse action", async () => {
    const answer = { worker: { ...worker, phase: "stopped" }, status: "interrupt_requested" };
    const fetchMock = vi.fn<Fetch>(async () => Response.json(answer));

    await expect(
      stopTessWorker(
        prepared(bearer),
        { worker: "worker-1", reason: "Krish stopped it" },
        fetchMock,
      ),
    ).resolves.toEqual(answer);

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://tess.example.test/api/tess/workers/stop");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({
      worker: "worker-1",
      reason: "Krish stopped it",
    });
  });

  it("decodes worker events from the server event stream", async () => {
    const frames = [
      {
        type: "worker_announcement",
        text: "The t3code fix is done.",
        urgent: false,
        workers: ["worker-1"],
        at: "2026-05-01T10:02:00.000Z",
      },
      {
        type: "worker_error",
        operation: "refresh",
        message: "The Dell is unreachable.",
        at: "2026-05-01T10:03:00.000Z",
      },
    ];
    const fetchMock = vi.fn<Fetch>(async () => sseResponse(frames));

    const stream = await streamTessWorkerEvents({ prepared: prepared(bearer), fetch: fetchMock });
    const seen: Array<{ readonly type: string }> = [];
    for await (const event of stream.events) seen.push(event);

    expect(seen).toEqual(frames);
    expect(fetchMock.mock.calls[0]![0]).toBe("https://tess.example.test/api/tess/workers/events");
  });

  it("declines DPoP authorization instead of inventing a header", async () => {
    await expect(
      getTessWorkersState(
        prepared({
          _tag: "Dpop",
          accessToken: "access",
        } as PreparedConnection["httpAuthorization"]),
        vi.fn<Fetch>(),
      ),
    ).rejects.toMatchObject({ code: "unsupported_authorization" });
    expect(TessWorkerClientError).toBeDefined();
  });

  it("keeps the shared session-pin wording available through the Tess client entrypoint", () => {
    expect(requestPinsSessionOpen("Keep this session open.")).toBe(true);
    expect(requestPinsSessionOpen("Keep going.")).toBe(false);
  });
});
