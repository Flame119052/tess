import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { BearerConnectionTarget } from "../connection/model.ts";
import type { PreparedConnection } from "../connection/model.ts";
import {
  closeTessBrowser,
  closeTessExcalidraw,
  getTessBrowserState,
  getTessExcalidrawState,
  runTessBrowserCommand,
  runTessExcalidrawCommand,
  streamTessBrowserEvents,
  TessBrowserClientError,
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

const browserState = {
  running: true,
  mode: "headless" as const,
  pid: 123,
  activeTabId: "tab-1",
  tabs: [{ id: "tab-1", url: "about:blank", title: "", active: true }],
  lastAction: "open",
  lastActionAt: "2026-05-01T10:00:00.000Z",
  lastError: null,
};

const boardState = {
  active: true,
  target: "local" as const,
  localUrl: "http://127.0.0.1:41337/board",
  title: "Architecture",
  theme: "light" as const,
  nodeCount: 2,
  linkCount: 1,
  revision: 4,
  fallbackReason: null,
  lastExportPaths: null,
  updatedAt: "2026-05-01T10:01:00.000Z",
  lastError: null,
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

describe("Tess browser client", () => {
  it("reads browser and board state with the session bearer", async () => {
    const fetchMock = vi.fn<Fetch>(async (input) =>
      Response.json(String(input).endsWith("/excalidraw/state") ? boardState : browserState),
    );

    await expect(getTessBrowserState(prepared(bearer), fetchMock)).resolves.toEqual(browserState);
    await expect(getTessExcalidrawState(prepared(bearer), fetchMock)).resolves.toEqual(boardState);

    expect(fetchMock.mock.calls[0]![0]).toBe("https://tess.example.test/api/tess/browser/state");
    expect(fetchMock.mock.calls[1]![0]).toBe("https://tess.example.test/api/tess/excalidraw/state");
    expect(new Headers(fetchMock.mock.calls[0]![1]?.headers).get("authorization")).toBe(
      "Bearer session-token",
    );
  });

  it("posts browser and Excalidraw commands", async () => {
    const answer = { ok: true, action: "open", data: { tabId: "tab-1" } };
    const fetchMock = vi.fn<Fetch>(async () => Response.json(answer));

    await expect(
      runTessBrowserCommand(
        prepared(bearer),
        { action: "open", url: "https://example.com" },
        fetchMock,
      ),
    ).resolves.toEqual(answer);
    await expect(
      runTessExcalidrawCommand(
        prepared(bearer),
        { action: "start", title: "Architecture", target: "local" },
        fetchMock,
      ),
    ).resolves.toEqual(answer);

    expect(fetchMock.mock.calls[0]![0]).toBe("https://tess.example.test/api/tess/browser/command");
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]?.body))).toEqual({
      action: "open",
      url: "https://example.com",
    });
    expect(fetchMock.mock.calls[1]![0]).toBe(
      "https://tess.example.test/api/tess/excalidraw/command",
    );
    expect(JSON.parse(String(fetchMock.mock.calls[1]![1]?.body))).toEqual({
      action: "start",
      title: "Architecture",
      target: "local",
    });
  });

  it("closes browser automation and the board through their reverse actions", async () => {
    const fetchMock = vi.fn<Fetch>(async () => Response.json({ closed: true }));

    await expect(closeTessBrowser(prepared(null), fetchMock)).resolves.toEqual({ closed: true });
    await expect(closeTessExcalidraw(prepared(null), fetchMock)).resolves.toEqual({ closed: true });

    expect(fetchMock.mock.calls[0]![0]).toBe("https://tess.example.test/api/tess/browser/close");
    expect(fetchMock.mock.calls[1]![0]).toBe("https://tess.example.test/api/tess/excalidraw/close");
    expect(fetchMock.mock.calls[0]![1]?.credentials).toBe("include");
  });

  it("decodes browser events from the server event stream", async () => {
    const frames = [
      {
        type: "browser_activity",
        action: "open",
        at: "2026-05-01T10:02:00.000Z",
      },
      {
        type: "excalidraw_revision",
        revision: 4,
        nodeCount: 2,
        linkCount: 1,
        at: "2026-05-01T10:03:00.000Z",
      },
    ];
    const fetchMock = vi.fn<Fetch>(async () => sseResponse(frames));

    const stream = await streamTessBrowserEvents({ prepared: prepared(bearer), fetch: fetchMock });
    const seen: Array<{ readonly type: string }> = [];
    for await (const event of stream.events) seen.push(event);

    expect(seen).toEqual(frames);
    expect(fetchMock.mock.calls[0]![0]).toBe("https://tess.example.test/api/tess/browser/events");
  });

  it("declines DPoP authorization instead of inventing a header", async () => {
    await expect(
      getTessBrowserState(
        prepared({
          _tag: "Dpop",
          accessToken: "access",
        } as PreparedConnection["httpAuthorization"]),
        vi.fn<Fetch>(),
      ),
    ).rejects.toMatchObject({ code: "unsupported_authorization" });
    expect(TessBrowserClientError).toBeDefined();
  });
});
