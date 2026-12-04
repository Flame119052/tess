import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { BearerConnectionTarget } from "../connection/model.ts";
import type { PreparedConnection } from "../connection/model.ts";
import {
  addTessRuntimeConnector,
  authorizeTessRuntimeConnector,
  getTessRuntimeBrain,
  getTessRuntimeStatus,
  listTessRuntimeConnectors,
  listTessRuntimeTraces,
  removeTessRuntimeConnector,
  resetTessRuntimeConversation,
  setTessRuntimeConnectorEnabled,
  interpretTessSessionReply,
  maintainTessRuntimeSession,
  requestPinsSessionOpen,
  respondToTessRuntimeSession,
  streamTessRuntimeConnectorEvents,
  streamTessRuntimeSessionEvents,
  updateTessRuntimeConnectorScope,
  setTessRuntimeBrain,
  setTessRuntimeRoleModel,
  clearTessRuntimeRoleModel,
  streamTessRuntimeTurn,
  TessRuntimeClientError,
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
      subscription: {
        providerInstanceId: "",
        model: "test-model",
        ready: false,
        detail: "Subscription mode needs a connected provider instance in Tess settings.",
        warmSessionCount: 0,
      },
      session: {
        sessionId: "default",
        state: "active",
        maintainSession: false,
        idleMs: 0,
        inactivityTimeoutMs: 900_000,
        endPromptGraceMs: 25_000,
        promptExpiresAt: null,
      },
    };
    const fetchMock = vi.fn<Fetch>(async () => Response.json(status));

    await expect(getTessRuntimeStatus(prepared(bearer), fetchMock)).resolves.toEqual(status);
    expect(fetchMock.mock.calls[0]![0]).toBe("https://tess.example.test/api/tess/runtime/status");
  });

  it("posts conversation reset and reads traces with their limit", async () => {
    const fetchMock = vi.fn<Fetch>(async (input) => {
      const url = String(input);
      if (url.includes("/reset")) return Response.json({ cleared: true });
      return Response.json({ traces: [] });
    });

    await expect(
      resetTessRuntimeConversation(prepared(bearer), { sessionId: "default" }, fetchMock),
    ).resolves.toEqual({ cleared: true });
    await expect(listTessRuntimeTraces(prepared(bearer), 25, fetchMock)).resolves.toEqual({
      traces: [],
    });

    expect(fetchMock.mock.calls[0]![0]).toBe("https://tess.example.test/api/tess/runtime/reset");
    expect(fetchMock.mock.calls[0]![1]).toMatchObject({
      method: "POST",
      body: JSON.stringify({ sessionId: "default" }),
    });
    expect(fetchMock.mock.calls[1]![0]).toBe(
      "https://tess.example.test/api/tess/runtime/traces?limit=25",
    );
    expect(fetchMock.mock.calls[1]![1]).toMatchObject({ method: "GET" });
  });

  it("reads Tess's brain catalog as JSON", async () => {
    const catalog = {
      brain: {
        providerMode: "subscription-cli",
        providerInstanceId: "claude-main",
        model: "claude-haiku-5-5",
        automatic: true,
      },
      providers: [
        {
          instanceId: "claude-main",
          driverKind: "claudeAgent",
          displayName: "Claude",
          enabled: true,
          supported: true,
          detail: null,
          models: [
            {
              id: "claude-haiku-5-5",
              name: "Claude Haiku 5.5",
              isDefault: false,
              isCustom: false,
              isLegacy: false,
            },
          ],
        },
      ],
    };
    const fetchMock = vi.fn<Fetch>(async () => Response.json(catalog));

    await expect(getTessRuntimeBrain(prepared(bearer), fetchMock)).resolves.toEqual(catalog);
    expect(fetchMock.mock.calls[0]![0]).toBe("https://tess.example.test/api/tess/runtime/brain");
  });

  it("posts Tess's brain selection and returns the effective catalog", async () => {
    const catalog = {
      brain: {
        providerMode: "subscription-cli",
        providerInstanceId: "claude-main",
        model: "claude-haiku-5-5",
        automatic: false,
      },
      providers: [],
    };
    const fetchMock = vi.fn<Fetch>(async () => Response.json(catalog));

    await expect(
      setTessRuntimeBrain(
        prepared(bearer),
        {
          providerMode: "subscription-cli",
          providerInstanceId: "claude-main",
          model: "claude-haiku-5-5",
        },
        fetchMock,
      ),
    ).resolves.toEqual(catalog);

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://tess.example.test/api/tess/runtime/brain");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({
      providerMode: "subscription-cli",
      providerInstanceId: "claude-main",
      model: "claude-haiku-5-5",
    });
  });

  it("posts a role model override and clears it through the reverse helper", async () => {
    const catalog = { brain: {}, roleModels: {}, providers: [] };
    const fetchMock = vi.fn<Fetch>(async () => Response.json(catalog));

    await expect(
      setTessRuntimeRoleModel(
        prepared(bearer),
        {
          role: "selfImprovementScout",
          selection: {
            instanceId: ProviderInstanceId.make("opencode-main"),
            model: "opencode/deepseek-v4.1-flash-free",
          },
        },
        fetchMock,
      ),
    ).resolves.toEqual(catalog);
    await expect(
      clearTessRuntimeRoleModel(prepared(bearer), "selfImprovementScout", fetchMock),
    ).resolves.toEqual(catalog);

    expect(fetchMock.mock.calls[0]![0]).toBe(
      "https://tess.example.test/api/tess/runtime/role-models",
    );
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]?.body))).toEqual({
      role: "selfImprovementScout",
      selection: {
        instanceId: "opencode-main",
        model: "opencode/deepseek-v4.1-flash-free",
      },
    });
    expect(JSON.parse(String(fetchMock.mock.calls[1]![1]?.body))).toEqual({
      role: "selfImprovementScout",
      selection: null,
    });
  });

  it("keeps the server's plain-language brain error in the client error", async () => {
    const failure = await setTessRuntimeBrain(
      prepared(bearer),
      { providerMode: "subscription-cli", providerInstanceId: "missing" },
      vi.fn<Fetch>(async () =>
        Response.json(
          {
            error: "provider_unknown",
            detail: 'No connected provider instance is named "missing".',
          },
          { status: 409 },
        ),
      ),
    ).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(TessRuntimeClientError);
    expect(failure).toMatchObject({
      code: "rejected",
      status: 409,
      detail: 'No connected provider instance is named "missing".',
    });
  });

  it("pins a session open through the maintain route", async () => {
    const answer = {
      sessionId: "default",
      maintainSession: true,
      session: {
        sessionId: "default",
        state: "active" as const,
        maintainSession: true,
        idleMs: 0,
        inactivityTimeoutMs: 900_000,
        endPromptGraceMs: 25_000,
        promptExpiresAt: null,
      },
    };
    const fetchMock = vi.fn<Fetch>(async () => Response.json(answer));

    await expect(
      maintainTessRuntimeSession(
        prepared(bearer),
        { maintainSession: true, sessionId: "default" },
        fetchMock,
      ),
    ).resolves.toEqual(answer);

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://tess.example.test/api/tess/runtime/session/maintain");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({
      maintainSession: true,
      sessionId: "default",
    });
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer session-token");
  });

  it("answers the end-of-session prompt with words or a decision", async () => {
    const fetchMock = vi.fn<Fetch>(async () =>
      Response.json({
        sessionId: "default",
        action: "keep",
        state: "active",
        ended: false,
        maintainSession: false,
      }),
    );

    const answer = await respondToTessRuntimeSession(
      prepared(bearer),
      { utterance: "Keep it open please." },
      fetchMock,
    );
    expect(answer).toMatchObject({ action: "keep", ended: false });
    expect(fetchMock.mock.calls[0]![0]).toBe(
      "https://tess.example.test/api/tess/runtime/session/respond",
    );
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]?.body))).toEqual({
      utterance: "Keep it open please.",
    });
  });

  it("reads session lifecycle events as they arrive", async () => {
    const fetchMock = vi.fn<Fetch>(async () =>
      sseResponse([
        {
          type: "session_end_prompt",
          sessionId: "default",
          prompt:
            "We've been quiet for 15 minutes. Alright if I end this session and start fresh next time?",
          inactivityTimeoutMs: 900_000,
          endPromptGraceMs: 25_000,
          expiresAt: "2026-05-01T10:15:25.000Z",
        },
        { type: "session_ended", sessionId: "default", reason: "grace_expired" },
      ]),
    );

    const stream = await streamTessRuntimeSessionEvents({
      prepared: prepared(null),
      fetch: fetchMock,
    });
    expect(await collect(stream.events)).toEqual([
      expect.objectContaining({ type: "session_end_prompt", sessionId: "default" }),
      { type: "session_ended", sessionId: "default", reason: "grace_expired" },
    ]);

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://tess.example.test/api/tess/runtime/session/events");
    expect(init?.method).toBe("GET");
    // The cookie client sends no authorization header; the desktop path holds the cookie.
    expect(new Headers(init?.headers).get("authorization")).toBeNull();
  });

  it("calls every connector lifecycle helper with its route and payload", async () => {
    const connector = {
      id: "github",
      presetId: "github",
      label: "GitHub",
      transport: "http" as const,
      enabled: true,
      authorization: "authorized" as const,
      capabilities: ["read" as const, "search" as const],
      toolAllowlist: [],
      requiredSecrets: ["token"],
      args: [],
      env: {},
      url: "https://api.githubcopilot.com/mcp/",
      headers: {},
      authConfigured: true,
      createdAt: "2026-05-01T10:00:00.000Z",
      updatedAt: "2026-05-01T10:00:00.000Z",
    };
    const mutation = { connector, connectors: [connector] };
    const fetchMock = vi.fn<Fetch>(async () =>
      Response.json({
        catalog: [
          {
            presetId: "github",
            label: "GitHub",
            description: "GitHub MCP",
            transport: "http",
            capabilities: ["read", "search"],
            requiredSecrets: ["token"],
            configurableRoots: false,
          },
        ],
        ...mutation,
      }),
    );

    await listTessRuntimeConnectors(prepared(bearer), fetchMock);
    await addTessRuntimeConnector(prepared(bearer), { presetId: "github" }, fetchMock);
    await authorizeTessRuntimeConnector(
      prepared(bearer),
      { id: "github", secrets: { token: "github-secret" } },
      fetchMock,
    );
    await updateTessRuntimeConnectorScope(
      prepared(bearer),
      { id: "github", capabilities: ["read"], toolAllowlist: ["get_issue"] },
      fetchMock,
    );
    await setTessRuntimeConnectorEnabled(
      prepared(bearer),
      { id: "github", enabled: false },
      fetchMock,
    );
    await removeTessRuntimeConnector(prepared(bearer), { id: "github" }, fetchMock);

    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      "https://tess.example.test/api/tess/runtime/connectors",
      "https://tess.example.test/api/tess/runtime/connectors",
      "https://tess.example.test/api/tess/runtime/connectors/authorize",
      "https://tess.example.test/api/tess/runtime/connectors/scope",
      "https://tess.example.test/api/tess/runtime/connectors/enabled",
      "https://tess.example.test/api/tess/runtime/connectors/remove",
    ]);
    expect(JSON.parse(String(fetchMock.mock.calls[2]![1]?.body))).toEqual({
      id: "github",
      secrets: { token: "github-secret" },
    });
  });

  it("reads connector lifecycle events as they arrive", async () => {
    const fetchMock = vi.fn<Fetch>(async () =>
      sseResponse([
        {
          type: "connector_added",
          connector: {
            id: "github",
            presetId: "github",
            label: "GitHub",
            transport: "http",
            enabled: true,
            authorization: "authorized",
            capabilities: ["read"],
            toolAllowlist: [],
            requiredSecrets: ["token"],
            args: [],
            env: {},
            url: "https://api.githubcopilot.com/mcp/",
            headers: {},
            authConfigured: true,
            createdAt: "2026-05-01T10:00:00.000Z",
            updatedAt: "2026-05-01T10:00:00.000Z",
          },
        },
        { type: "connector_removed", id: "github", label: "GitHub" },
      ]),
    );

    const stream = await streamTessRuntimeConnectorEvents({
      prepared: prepared(bearer),
      fetch: fetchMock,
    });
    expect(await collect(stream.events)).toEqual([
      expect.objectContaining({ type: "connector_added" }),
      { type: "connector_removed", id: "github", label: "GitHub" },
    ]);
    expect(fetchMock.mock.calls[0]![0]).toBe(
      "https://tess.example.test/api/tess/runtime/connectors/events",
    );
  });

  it("reads a spoken answer the same way the server does", () => {
    expect(interpretTessSessionReply("Yes, keep this session open.")).toBe("keep");
    expect(interpretTessSessionReply("Don't end it yet.")).toBe("keep");
    expect(interpretTessSessionReply("You can wrap up when idle.")).toBe("end");
    expect(interpretTessSessionReply("Yes, go ahead.")).toBe("end");
    expect(interpretTessSessionReply("What's the weather like?")).toBeNull();
    expect(requestPinsSessionOpen("Keep this session open.")).toBe(true);
    expect(requestPinsSessionOpen("Keep going.")).toBe(false);
  });
});
