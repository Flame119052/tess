import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { BearerConnectionTarget } from "../connection/model.ts";
import type { PreparedConnection } from "../connection/model.ts";
import {
  getTessCallerDevices,
  grantTessCallerDevices,
  revokeTessCallerDevices,
  stopTessCallerDeviceUse,
  streamTessCallerDeviceEvents,
  getTessEntityLog,
  getTessEntityStatus,
  listTessEntityHosts,
  moveTessEntityNow,
  resolveTessEntityFollowUrl,
  setTessEntityPin,
  streamTessEntityEvents,
  decideTessRuntimeIntent,
  correctTessRuntimeMemory,
  actOnTessDream,
  getTessDream,
  getTessDreamSettings,
  decideTessMindReview,
  appraiseTessMindPersona,
  decideTessMindTrait,
  getTessMindGraph,
  getTessMindPersona,
  getTessMindLocalModels,
  getTessMindRoles,
  getTessMindSettings,
  getTessMindSceneThresholds,
  getTessMindSceneTolerance,
  getTessMindWeekly,
  getTessRsiApprovalPage,
  decideTessRsiProposal,
  setTessRsiKillSwitch,
  rollbackTessRsiProposal,
  recordTessMindSceneDecision,
  listTessMindSkills,
  listTessMindTraits,
  reportTessMindVoiceAffect,
  retireTessMindSkill,
  runTessMindDream,
  searchTessMind,
  setTessMindExpressiveness,
  setTessMindRoles,
  updateTessMindSettings,
  listTessMindReviews,
  previewTessMindContext,
  streamTessMindEvents,
  listTessDreams,
  setTessDreamSettings,
  streamTessDreamEvents,
  deepLookTessRuntimeActivity,
  deleteTessRuntimeActivity,
  deleteTessRuntimeSession,
  dismissTessRuntimeLiveActivity,
  excludeTessRuntimeActivityApp,
  dismissTessRuntimeProactiveSuggestion,
  editTessRuntimeMemory,
  evaluateTessRuntimeProactive,
  exportTessRuntimeMemory,
  forgetTessRuntimeMemory,
  getTessRuntimeActivity,
  getTessRuntimeLiveActivity,
  getTessRuntimeProfile,
  getTessRuntimeRiskPolicy,
  getTessRuntimeStatus,
  getTessRuntimeCapabilities,
  getTessPersonalMemory,
  addTessRuntimeConnector,
  authorizeTessRuntimeConnector,
  getTessRuntimeBrain,
  listTessRuntimeConnectors,
  listTessRuntimeTraces,
  removeTessRuntimeConnector,
  resetTessRuntimeConversation,
  setTessRuntimeConnectorEnabled,
  interpretTessSessionReply,
  includeTessRuntimeActivityApp,
  listTessRuntimeActivity,
  listTessRuntimeMemories,
  listTessRuntimeProactiveSuggestions,
  listTessRuntimeSessions,
  maintainTessRuntimeSession,
  pauseTessRuntimeActivity,
  parkTessVoiceNotification,
  pinTessRuntimeMemory,
  previewTessRuntimeContext,
  readTessRuntimeSession,
  requestPinsSessionOpen,
  respondToTessRuntimeSession,
  resetTessRuntimeProfile,
  resumeTessRuntimeActivity,
  rollupTessRuntimeActivity,
  restoreTessRuntimeLiveActivity,
  restoreTessRuntimeProactiveSuggestion,
  saveTessRuntimeMemory,
  setTessRuntimeLiveActivityEnabled,
  setTessRuntimeActivityRetentionDays,
  streamTessRuntimeActivityEvents,
  streamTessRuntimeLiveActivityEvents,
  streamTessRuntimeMemoryEvents,
  streamTessRuntimeProfileEvents,
  streamTessPersonalMemoryEvents,
  streamTessRuntimeProactiveEvents,
  streamTessRuntimeSessionEvents,
  streamTessRuntimeSessionArchiveEvents,
  streamTessRuntimeConnectorEvents,
  updateTessRuntimeConnectorScope,
  setTessRuntimeBrain,
  setTessRuntimeRoleModel,
  clearTessRuntimeRoleModel,
  streamTessRuntimeTurn,
  updateTessRuntimeProfile,
  updateTessPersonalMemory,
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
  it("gets and updates dream settings", async () => {
    const settings = {
      enabled: true,
      allowRemote: false,
      idleMs: 60000,
      intervalMs: 60000,
      dailyInputBytes: 1000,
      outputTokens: 64,
    };
    const state = {
      settings,
      status: "idle",
      usedInputBytes: 0,
      lastStarted: null,
      lastModel: null,
    };
    const fetchMock = vi
      .fn<Fetch>()
      .mockResolvedValueOnce(Response.json(state))
      .mockResolvedValueOnce(Response.json(state));
    expect(await getTessDreamSettings(prepared(bearer), fetchMock)).toEqual(state);
    expect(await setTessDreamSettings(prepared(bearer), settings, fetchMock)).toEqual(state);
  });
  it("loads dream journals, takes review actions and listens for updates", async () => {
    const journal = { id: "dream-1", created: 1, model: "test", status: "ready", changes: [] };
    const fetchMock = vi
      .fn<Fetch>()
      .mockResolvedValueOnce(Response.json({ dreams: [journal] }))
      .mockResolvedValueOnce(Response.json({ dream: journal }))
      .mockResolvedValueOnce(Response.json({ updated: true }))
      .mockResolvedValueOnce(sseResponse([{ type: "dream_changed" }]));
    const connection = prepared(bearer);
    expect((await listTessDreams(connection, fetchMock)).dreams).toHaveLength(1);
    expect((await getTessDream(connection, "dream-1", fetchMock)).dream.id).toBe("dream-1");
    expect(
      await actOnTessDream(connection, { type: "rollback", dreamId: "dream-1" }, fetchMock),
    ).toEqual({ updated: true });
    const events = await streamTessDreamEvents({ prepared: connection, fetch: fetchMock });
    expect(await collect(events.events)).toEqual([{ type: "dream_changed" }]);
  });
  it("drives the mind routes and listens for mind events", async () => {
    const entry = { id: "r1", system: "graph", refId: "f1", summary: "s", status: "rolled_back" };
    const fetchMock = vi
      .fn<Fetch>()
      .mockResolvedValueOnce(Response.json({ entries: [] }))
      .mockResolvedValueOnce(Response.json(entry))
      .mockResolvedValueOnce(Response.json({ text: "", bytes: 0, decisions: [], ms: 1 }))
      .mockResolvedValueOnce(sseResponse([{ type: "settings_changed", revision: 2 }]));
    const connection = prepared(bearer);
    await listTessMindReviews(connection, "applied", fetchMock);
    expect(String(fetchMock.mock.calls[0]![0])).toContain("/api/tess/mind/reviews?status=applied");
    const decided = await decideTessMindReview(
      connection,
      { id: "r1", decision: "rollback", expectedRevision: 0 },
      fetchMock,
    );
    expect(decided.status).toBe("rolled_back");
    expect(JSON.parse(String(fetchMock.mock.calls[1]![1]!.body))).toMatchObject({
      decision: "rollback",
    });
    expect(
      (await previewTessMindContext(connection, { input: "hi", mode: "voice" }, fetchMock)).bytes,
    ).toBe(0);
    const events = await streamTessMindEvents({ prepared: connection, fetch: fetchMock });
    expect(await collect(events.events)).toEqual([{ type: "settings_changed", revision: 2 }]);
  });
  it.each([
    ["GET", "/api/tess/mind/roles", (c: PreparedConnection, f: Fetch) => getTessMindRoles(c, f)],
    [
      "GET",
      "/api/tess/mind/local-models",
      (c: PreparedConnection, f: Fetch) => getTessMindLocalModels(c, f),
    ],
    [
      "POST",
      "/api/tess/mind/scene-decisions",
      (c: PreparedConnection, f: Fetch) =>
        recordTessMindSceneDecision(
          c,
          {
            moment_id: "moment-1",
            scene_state: "owner_alone",
            decision: "answer",
            reaction: "engaged",
            topic: "builds",
            app: "Terminal",
          },
          f,
        ),
    ],
    [
      "GET",
      "/api/tess/mind/scene-decisions/thresholds",
      (c: PreparedConnection, f: Fetch) => getTessMindSceneThresholds(c, f),
    ],
    [
      "GET",
      "/api/tess/mind/scene-decisions/tolerance?scene_state=owner_alone",
      (c: PreparedConnection, f: Fetch) => getTessMindSceneTolerance(c, "owner_alone", f),
    ],
    [
      "POST",
      "/api/tess/runtime/notifications/park",
      (c: PreparedConnection, f: Fetch) =>
        parkTessVoiceNotification(c, { text: "Park this", moment_id: "moment-1" }, f),
    ],
    [
      "POST",
      "/api/tess/mind/roles",
      (c: PreparedConnection, f: Fetch) =>
        setTessMindRoles(c, { roles: [], expectedRevision: 0 }, f),
    ],
    [
      "GET",
      "/api/tess/mind/traits?subject=owner&all=1",
      (c: PreparedConnection, f: Fetch) => listTessMindTraits(c, { includeRetired: true }, f),
    ],
    [
      "POST",
      "/api/tess/mind/traits/decide",
      (c: PreparedConnection, f: Fetch) =>
        decideTessMindTrait(c, { id: "t", decision: "reject", expectedRevision: 1 }, f),
    ],
    [
      "POST",
      "/api/tess/mind/graph",
      (c: PreparedConnection, f: Fetch) => getTessMindGraph(c, { entity: "mum" }, f),
    ],
    ["GET", "/api/tess/mind/skills", (c: PreparedConnection, f: Fetch) => listTessMindSkills(c, f)],
    [
      "POST",
      "/api/tess/mind/skills/retire",
      (c: PreparedConnection, f: Fetch) => retireTessMindSkill(c, { id: "s" }, f),
    ],
    [
      "GET",
      "/api/tess/mind/persona",
      (c: PreparedConnection, f: Fetch) => getTessMindPersona(c, f),
    ],
    [
      "POST",
      "/api/tess/mind/persona/appraise",
      (c: PreparedConnection, f: Fetch) =>
        appraiseTessMindPersona(c, { event: "praise", reason: "r" }, f),
    ],
    [
      "POST",
      "/api/tess/mind/persona/expressiveness",
      (c: PreparedConnection, f: Fetch) => setTessMindExpressiveness(c, { value: 0.5 }, f),
    ],
    [
      "POST",
      "/api/tess/mind/voice-affect",
      (c: PreparedConnection, f: Fetch) =>
        reportTessMindVoiceAffect(c, { subject: "owner", features: {} }, f),
    ],
    [
      "POST",
      "/api/tess/mind/search",
      (c: PreparedConnection, f: Fetch) => searchTessMind(c, { query: "q" }, f),
    ],
    [
      "GET",
      "/api/tess/mind/settings",
      (c: PreparedConnection, f: Fetch) => getTessMindSettings(c, f),
    ],
    [
      "POST",
      "/api/tess/mind/settings",
      (c: PreparedConnection, f: Fetch) =>
        updateTessMindSettings(c, { reset: true, expectedRevision: 0 }, f),
    ],
    [
      "POST",
      "/api/tess/mind/dream",
      (c: PreparedConnection, f: Fetch) => runTessMindDream(c, {}, f),
    ],
    ["GET", "/api/tess/mind/weekly", (c: PreparedConnection, f: Fetch) => getTessMindWeekly(c, f)],
    [
      "GET",
      "/api/tess/rsi/approval-page",
      (c: PreparedConnection, f: Fetch) => getTessRsiApprovalPage(c, f),
    ],
    [
      "POST",
      "/api/tess/rsi/approval-decision",
      (c: PreparedConnection, f: Fetch) =>
        decideTessRsiProposal(c, { proposalId: "p1", approved: false }, f),
    ],
    [
      "POST",
      "/api/tess/rsi/kill-switch",
      (c: PreparedConnection, f: Fetch) => setTessRsiKillSwitch(c, { engaged: true }, f),
    ],
    [
      "POST",
      "/api/tess/rsi/rollback",
      (c: PreparedConnection, f: Fetch) => rollbackTessRsiProposal(c, { proposalId: "p1" }, f),
    ],
  ] as const)("%s %s", async (method, path, invoke) => {
    const fetchMock = vi.fn<Fetch>().mockResolvedValueOnce(Response.json({}));
    await invoke(prepared(bearer), fetchMock);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toMatch(new RegExp(`${path.replace(/[?]/g, "\\?")}$`));
    expect(init?.method).toBe(method);
  });
  it("submits a revision-bound correction", async () => {
    const fetchMock = vi.fn<Fetch>().mockResolvedValueOnce(Response.json({ id: "new-memory" }));
    const input = {
      id: "old-memory",
      text: "coffee",
      provenance: "synthetic:1",
      expectedRevision: 2,
    };
    await expect(correctTessRuntimeMemory(prepared(bearer), input, fetchMock)).resolves.toEqual({
      id: "new-memory",
    });
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
      "https://tess.example.test/api/tess/runtime/memory/correct",
    );
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual(input);
  });
  it("loads, updates, and subscribes to personal memory", async () => {
    const fetchMock = vi
      .fn<Fetch>()
      .mockResolvedValueOnce(
        Response.json({ card: { text: "", bytes: 0 }, aliases: [], neverSay: [] }),
      )
      .mockResolvedValueOnce(Response.json({ updated: true }))
      .mockResolvedValueOnce(sseResponse([{ type: "personal_memory_changed" }]));
    const connection = prepared(bearer);
    await expect(getTessPersonalMemory(connection, fetchMock)).resolves.toMatchObject({
      aliases: [],
    });
    await expect(
      updateTessPersonalMemory(connection, { type: "alias_remove", id: "alias-1" }, fetchMock),
    ).resolves.toEqual({ updated: true });
    const events = await streamTessPersonalMemoryEvents({ prepared: connection, fetch: fetchMock });
    await expect(collect(events.events)).resolves.toEqual([{ type: "personal_memory_changed" }]);
  });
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

  it("sends voice context without forwarding client speaker verification", async () => {
    const voiceTurn = {
      input: "What time is it?",
      sessionId: "voice-1",
      channel: "voice",
      preferFast: true,
      speakerSubject: "guest:alex",
    } as const;
    const webRequest = {
      ...voiceTurn,
      speaker: { type: "guest", profileId: "alex" },
    } as const;
    const fetchMock = vi.fn<Fetch>(async (_url, init) =>
      "speaker" in JSON.parse(String(init?.body))
        ? new Response(JSON.stringify({ error: "untrusted_speaker_signal" }), { status: 400 })
        : sseResponse([]),
    );

    await expect(
      streamTessRuntimeTurn({ prepared: prepared(bearer), request: webRequest, fetch: fetchMock }),
    ).resolves.toMatchObject({ events: expect.anything() });
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual(voiceTurn);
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

  it("reads the risky-action policy as JSON", async () => {
    const policy = {
      policy: [
        {
          riskLevel: "destructive",
          confirmation: "owner_presence",
          challenge: "blink",
          summary: "Deletes, overwrites, revokes, or otherwise destroys data.",
          examples: ["delete files"],
        },
      ],
      tools: [{ name: "delete_file", description: "Delete a file", riskLevel: "destructive" }],
    };
    const fetchMock = vi.fn<Fetch>(async () => Response.json(policy));

    await expect(getTessRuntimeRiskPolicy(prepared(bearer), fetchMock)).resolves.toEqual(policy);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://tess.example.test/api/tess/runtime/policy");
    expect(init?.method).toBe("GET");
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

  it("calls Tess memory capability routes", async () => {
    const memory = {
      id: "mem_1",
      kind: "semantic",
      text: "Krish calls the control center Lira.",
      scope: "global",
      projectId: null,
      threadId: null,
      provenance: "owner_explicit",
      confidence: 1,
      pinned: false,
      created: 1,
      updatedAt: null,
      lastAccessed: null,
      supersededBy: null,
      revision: 1,
      subject: "owner",
      layer: "semantic",
      archived: false,
    };
    const fetchMock = vi
      .fn<Fetch>()
      .mockResolvedValueOnce(Response.json({ memories: [memory], count: 1 }))
      .mockResolvedValueOnce(Response.json({ id: memory.id }))
      .mockResolvedValueOnce(Response.json({ updated: true }))
      .mockResolvedValueOnce(Response.json({ updated: true }))
      .mockResolvedValueOnce(
        Response.json({
          phase: "preview",
          token: "token",
          count: 1,
          matches: [{ id: memory.id, snippet: memory.text }],
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          generatedAt: 2,
          memories: [memory],
          personalMemory: { card: { text: "", bytes: 0 }, aliases: [], neverSay: [] },
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          capabilities: [
            {
              id: "memory.export",
              description: "Export memory.",
              method: "GET",
              path: "/api/tess/runtime/memory/export",
              reverseAction: null,
              destructive: false,
            },
          ],
        }),
      );
    const connection = prepared(bearer);

    await expect(
      listTessRuntimeMemories(
        connection,
        { query: "Lira", subject: "owner", includeArchived: true },
        fetchMock,
      ),
    ).resolves.toMatchObject({ memories: [memory] });
    await expect(
      saveTessRuntimeMemory(
        connection,
        { text: "Krish calls the control center Lira.", scope: "global" },
        fetchMock,
      ),
    ).resolves.toMatchObject({ id: memory.id });
    await expect(
      editTessRuntimeMemory(
        connection,
        { id: "mem_1", text: "Lira is the control center." },
        fetchMock,
      ),
    ).resolves.toMatchObject({ updated: true });
    await expect(
      pinTessRuntimeMemory(connection, { id: "mem_1", pinned: true }, fetchMock),
    ).resolves.toMatchObject({ updated: true });
    await expect(
      forgetTessRuntimeMemory(
        connection,
        { selector: { type: "all" }, phase: { phase: "preview" } },
        fetchMock,
      ),
    ).resolves.toMatchObject({ phase: "preview", token: "token" });

    await expect(exportTessRuntimeMemory(connection, fetchMock)).resolves.toMatchObject({
      memories: [memory],
    });
    await expect(getTessRuntimeCapabilities(connection, fetchMock)).resolves.toMatchObject({
      capabilities: [{ id: "memory.export" }],
    });

    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      "https://tess.example.test/api/tess/runtime/memory?query=Lira&subject=owner&includeArchived=true",
      "https://tess.example.test/api/tess/runtime/memory",
      "https://tess.example.test/api/tess/runtime/memory/edit",
      "https://tess.example.test/api/tess/runtime/memory/pin",
      "https://tess.example.test/api/tess/runtime/memory/forget",
      "https://tess.example.test/api/tess/runtime/memory/export",
      "https://tess.example.test/api/tess/runtime/capabilities",
    ]);
    expect(JSON.parse(String(fetchMock.mock.calls[4]![1]?.body))).toEqual({
      selector: { type: "all" },
      phase: { phase: "preview" },
    });
  });

  it("calls Tess decision and proactive capability routes", async () => {
    const suggestion = {
      id: "sug_1",
      text: "The build may be failing.",
      createdAt: "2026-05-01T10:00:00.000Z",
      source: "default",
      dismissedAt: null,
    };
    const fetchMock = vi
      .fn<Fetch>()
      .mockResolvedValueOnce(
        Response.json({ decision: "act", reason: "Tess was addressed.", confidence: 0.9 }),
      )
      .mockResolvedValueOnce(Response.json({ enabled: true, rateLimited: false, suggestion }))
      .mockResolvedValueOnce(
        Response.json({ enabled: true, suggestions: [suggestion], rateLimitedUntil: null }),
      )
      .mockResolvedValueOnce(Response.json({ suggestion: { ...suggestion, dismissedAt: "x" } }))
      .mockResolvedValueOnce(Response.json({ suggestion }));
    const connection = prepared(bearer);

    await expect(
      decideTessRuntimeIntent(
        connection,
        { input: "Tess, check the build", wakeWordDetected: true, transcript: [] },
        fetchMock,
      ),
    ).resolves.toMatchObject({ decision: "act" });
    await expect(
      evaluateTessRuntimeProactive(connection, { input: "the build is failing" }, fetchMock),
    ).resolves.toMatchObject({ suggestion });
    await expect(
      listTessRuntimeProactiveSuggestions(connection, { includeDismissed: true }, fetchMock),
    ).resolves.toMatchObject({ suggestions: [suggestion] });
    await expect(
      dismissTessRuntimeProactiveSuggestion(connection, "sug_1", fetchMock),
    ).resolves.toMatchObject({ suggestion: expect.objectContaining({ dismissedAt: "x" }) });
    await expect(
      restoreTessRuntimeProactiveSuggestion(connection, "sug_1", fetchMock),
    ).resolves.toMatchObject({ suggestion });

    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      "https://tess.example.test/api/tess/runtime/intent",
      "https://tess.example.test/api/tess/runtime/proactive/evaluate",
      "https://tess.example.test/api/tess/runtime/proactive/suggestions?includeDismissed=true",
      "https://tess.example.test/api/tess/runtime/proactive/dismiss",
      "https://tess.example.test/api/tess/runtime/proactive/restore",
    ]);
  });

  it("reads Tess memory and proactive event streams", async () => {
    const memoryEvent = {
      type: "memories_changed",
      reason: "saved",
      memoryId: "mem_1",
    };
    const proactiveEvent = {
      type: "suggestion_created",
      suggestion: {
        id: "sug_1",
        text: "The build may be failing.",
        createdAt: "2026-05-01T10:00:00.000Z",
        source: "default",
        dismissedAt: null,
      },
    };
    const fetchMock = vi
      .fn<Fetch>()
      .mockResolvedValueOnce(sseResponse([memoryEvent]))
      .mockResolvedValueOnce(sseResponse([proactiveEvent]));

    const memoryStream = await streamTessRuntimeMemoryEvents({
      prepared: prepared(bearer),
      fetch: fetchMock,
    });
    const proactiveStream = await streamTessRuntimeProactiveEvents({
      prepared: prepared(bearer),
      fetch: fetchMock,
    });

    await expect(collect(memoryStream.events)).resolves.toEqual([memoryEvent]);
    await expect(collect(proactiveStream.events)).resolves.toEqual([proactiveEvent]);
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      "https://tess.example.test/api/tess/runtime/memory/events",
      "https://tess.example.test/api/tess/runtime/proactive/events",
    ]);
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

  it("recognizes when a spoken keep answer pins the session", () => {
    expect(requestPinsSessionOpen("Keep this session open.")).toBe(true);
    expect(requestPinsSessionOpen("Keep answering.")).toBe(false);
  });

  it("reads a spoken answer the same way the server does", () => {
    expect(interpretTessSessionReply("Yes, keep this session open.")).toBe("keep");
    expect(interpretTessSessionReply("Don't end it yet.")).toBe("keep");
    expect(interpretTessSessionReply("You can wrap up when idle.")).toBe("end");
    expect(interpretTessSessionReply("Yes, go ahead.")).toBe("end");
    expect(interpretTessSessionReply("What's the weather like?")).toBeNull();
  });

  it("calls Tess profile, live awareness, and context preview routes", async () => {
    const storedProfile = {
      profile: {
        preferredAnswerLength: "short",
        tone: "direct",
        names: { "study app": "Lira" },
        vocabulary: ["Lira"],
        likes: ["plain language"],
        dislikes: [],
      },
      revision: 2,
      updatedAt: "2026-05-01T10:00:00.000Z",
    };
    const activity = {
      id: "live_1",
      kind: "ci_failing",
      summary: "CI is failing on pull request #12.",
      threadId: "thread-1",
      projectId: "project-1",
      occurredAt: "2026-05-01T10:00:00.000Z",
      sequence: 1,
      dismissedAt: null,
    };
    const liveState = {
      enabled: true,
      focusedThreadId: "thread-1",
      focusedProjectId: "project-1",
      runningAgents: 1,
      items: [activity],
    };
    const preview = {
      text: "Memory: Lira",
      retentionOk: true,
      memoryIds: ["mem_1"],
      projectIds: ["project-1"],
      threadIds: ["thread-1"],
      assemblyMs: 1,
      sourceBytes: 12,
    };
    const fetchMock = vi
      .fn<Fetch>()
      .mockResolvedValueOnce(Response.json({ profile: storedProfile }))
      .mockResolvedValueOnce(Response.json({ profile: storedProfile }))
      .mockResolvedValueOnce(Response.json({ profile: storedProfile }))
      .mockResolvedValueOnce(Response.json({ state: liveState }))
      .mockResolvedValueOnce(Response.json({ state: { ...liveState, enabled: false } }))
      .mockResolvedValueOnce(
        Response.json({ updated: true, item: { ...activity, dismissedAt: "x" } }),
      )
      .mockResolvedValueOnce(Response.json({ updated: true, item: activity }))
      .mockResolvedValueOnce(Response.json(preview))
      .mockResolvedValueOnce(
        sseResponse([{ type: "profile_changed", reason: "updated", profile: storedProfile }]),
      )
      .mockResolvedValueOnce(sseResponse([{ type: "activity_created", item: activity }]));
    const connection = prepared(bearer);

    await expect(getTessRuntimeProfile(connection, fetchMock)).resolves.toMatchObject({
      profile: storedProfile,
    });
    await expect(
      updateTessRuntimeProfile(connection, { tone: "direct" }, fetchMock),
    ).resolves.toMatchObject({ profile: storedProfile });
    await expect(resetTessRuntimeProfile(connection, fetchMock)).resolves.toMatchObject({
      profile: storedProfile,
    });
    await expect(getTessRuntimeLiveActivity(connection, fetchMock)).resolves.toMatchObject({
      state: liveState,
    });
    await expect(
      setTessRuntimeLiveActivityEnabled(connection, false, fetchMock),
    ).resolves.toMatchObject({ state: expect.objectContaining({ enabled: false }) });
    await expect(
      dismissTessRuntimeLiveActivity(connection, activity.id, fetchMock),
    ).resolves.toMatchObject({ updated: true });
    await expect(
      restoreTessRuntimeLiveActivity(connection, activity.id, fetchMock),
    ).resolves.toMatchObject({ updated: true });
    await expect(
      previewTessRuntimeContext(connection, { input: "what just failed?" }, fetchMock),
    ).resolves.toMatchObject(preview);

    const profileEvents = await streamTessRuntimeProfileEvents({
      prepared: connection,
      fetch: fetchMock,
    });
    const liveEvents = await streamTessRuntimeLiveActivityEvents({
      prepared: connection,
      fetch: fetchMock,
    });
    await expect(collect(profileEvents.events)).resolves.toEqual([
      expect.objectContaining({ type: "profile_changed" }),
    ]);
    await expect(collect(liveEvents.events)).resolves.toEqual([
      expect.objectContaining({ type: "activity_created" }),
    ]);

    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      "https://tess.example.test/api/tess/runtime/profile",
      "https://tess.example.test/api/tess/runtime/profile",
      "https://tess.example.test/api/tess/runtime/profile/reset",
      "https://tess.example.test/api/tess/runtime/live",
      "https://tess.example.test/api/tess/runtime/live/enabled",
      "https://tess.example.test/api/tess/runtime/live/dismiss",
      "https://tess.example.test/api/tess/runtime/live/restore",
      "https://tess.example.test/api/tess/runtime/context/preview",
      "https://tess.example.test/api/tess/runtime/profile/events",
      "https://tess.example.test/api/tess/runtime/live/events",
    ]);
  });

  it("calls Tess activity routes and reads activity events", async () => {
    const status = {
      settings: { enabled: true, pausedUntil: null, excludedApps: [], retentionDays: 7 },
      recording: true,
      permission: "granted",
      permissionDetail: null,
      storageBytes: 128,
      eventCount: 1,
      lastEventAt: "2026-05-01T10:00:00.000Z",
      lastWriteAt: "2026-05-01T10:00:01.000Z",
      latestActivity: null,
      nowText: "Now: Safari · 2m",
      recentText: null,
      lastRollupAt: null,
      rollupCount: 0,
    };
    const entry = {
      id: "activity-1",
      occurredAt: "2026-05-01T10:00:00.000Z",
      lastSeenAt: "2026-05-01T10:02:00.000Z",
      dwellMs: 120_000,
      appName: "Safari",
      bundleId: "com.apple.Safari",
      windowTitle: "Tess",
      urlHost: "github.com",
      urlPath: "/Flame119052/t3code",
      source: "accessibility",
    };
    const capture = {
      capturedAt: "2026-05-01T10:03:00.000Z",
      appName: "Safari",
      bundleId: "com.apple.Safari",
      windowTitle: "Tess",
      urlHost: "github.com",
      urlPath: "/Flame119052/t3code",
      source: "accessibility",
      accessibilityText: "captured text",
      ocrText: null,
      screenshotUsed: false,
      secureInputSkipped: false,
      permission: "granted",
      truncated: false,
    };
    const fetchMock = vi
      .fn<Fetch>()
      .mockResolvedValueOnce(Response.json({ status }))
      .mockResolvedValueOnce(Response.json({ entries: [entry] }))
      .mockResolvedValueOnce(Response.json({ status }))
      .mockResolvedValueOnce(Response.json({ status }))
      .mockResolvedValueOnce(Response.json({ status }))
      .mockResolvedValueOnce(Response.json({ status }))
      .mockResolvedValueOnce(Response.json({ status }))
      .mockResolvedValueOnce(Response.json({ deleted: 1 }))
      .mockResolvedValueOnce(Response.json({ capture, kept: false, memoryId: null }))
      .mockResolvedValueOnce(
        Response.json({ created: true, summary: "summary", memoryId: "memory-1", eventCount: 1 }),
      )
      .mockResolvedValueOnce(sseResponse([{ type: "activity_recorded", entry }]));
    const connection = prepared(bearer);

    await expect(getTessRuntimeActivity(connection, fetchMock)).resolves.toEqual({ status });
    await expect(listTessRuntimeActivity(connection, { limit: 5 }, fetchMock)).resolves.toEqual({
      entries: [entry],
    });
    await expect(
      pauseTessRuntimeActivity(connection, { durationMs: 60_000 }, fetchMock),
    ).resolves.toEqual({ status });
    await expect(resumeTessRuntimeActivity(connection, fetchMock)).resolves.toEqual({ status });
    await expect(
      excludeTessRuntimeActivityApp(connection, { app: "Safari" }, fetchMock),
    ).resolves.toEqual({ status });
    await expect(
      includeTessRuntimeActivityApp(connection, { app: "Safari" }, fetchMock),
    ).resolves.toEqual({ status });
    await expect(
      setTessRuntimeActivityRetentionDays(connection, { retentionDays: 14 }, fetchMock),
    ).resolves.toEqual({ status });
    await expect(deleteTessRuntimeActivity(connection, { all: true }, fetchMock)).resolves.toEqual({
      deleted: 1,
    });
    await expect(
      deepLookTessRuntimeActivity(connection, { keep: false, maxChars: 500 }, fetchMock),
    ).resolves.toEqual({ capture, kept: false, memoryId: null });
    await expect(rollupTessRuntimeActivity(connection, fetchMock)).resolves.toEqual({
      created: true,
      summary: "summary",
      memoryId: "memory-1",
      eventCount: 1,
    });
    const events = await streamTessRuntimeActivityEvents({
      prepared: connection,
      fetch: fetchMock,
    });
    await expect(collect(events.events)).resolves.toEqual([
      expect.objectContaining({ type: "activity_recorded" }),
    ]);

    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      "https://tess.example.test/api/tess/runtime/activity",
      "https://tess.example.test/api/tess/runtime/activity/list",
      "https://tess.example.test/api/tess/runtime/activity/pause",
      "https://tess.example.test/api/tess/runtime/activity/resume",
      "https://tess.example.test/api/tess/runtime/activity/exclude",
      "https://tess.example.test/api/tess/runtime/activity/include",
      "https://tess.example.test/api/tess/runtime/activity/retention",
      "https://tess.example.test/api/tess/runtime/activity/delete",
      "https://tess.example.test/api/tess/runtime/activity/deep-look",
      "https://tess.example.test/api/tess/runtime/activity/rollup",
      "https://tess.example.test/api/tess/runtime/activity/events",
    ]);
  });

  it("calls Tess session archive routes and reads archive events", async () => {
    const summary = {
      sessionId: "default-archive",
      logicalSessionId: "default",
      state: "ended",
      startedAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:15:00.000Z",
      endedAt: "2026-01-01T00:15:00.000Z",
      endReason: "grace_expired",
      summary: "Previous Tess session summary: Krish discussed Tess.",
      messageCount: 2,
      traceCount: 1,
    };
    const record = {
      ...summary,
      messages: [
        { role: "user", content: "What were we doing?" },
        { role: "assistant", content: "Tess." },
      ],
      traces: [],
    };
    const fetchMock = vi
      .fn<Fetch>()
      .mockResolvedValueOnce(Response.json({ sessions: [summary] }))
      .mockResolvedValueOnce(Response.json({ session: record }))
      .mockResolvedValueOnce(Response.json({ deleted: true }))
      .mockResolvedValueOnce(sseResponse([{ type: "session_archived", session: summary }]));
    const connection = prepared(bearer);

    await expect(listTessRuntimeSessions(connection, fetchMock)).resolves.toEqual({
      sessions: [summary],
    });
    await expect(
      readTessRuntimeSession(connection, { sessionId: summary.sessionId }, fetchMock),
    ).resolves.toEqual({ session: record });
    await expect(
      deleteTessRuntimeSession(connection, { sessionId: summary.sessionId }, fetchMock),
    ).resolves.toEqual({ deleted: true });
    const events = await streamTessRuntimeSessionArchiveEvents({
      prepared: connection,
      fetch: fetchMock,
    });
    await expect(collect(events.events)).resolves.toEqual([
      expect.objectContaining({ type: "session_archived" }),
    ]);

    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      "https://tess.example.test/api/tess/runtime/sessions",
      "https://tess.example.test/api/tess/runtime/sessions/read",
      "https://tess.example.test/api/tess/runtime/sessions/delete",
      "https://tess.example.test/api/tess/runtime/sessions/events",
    ]);
    expect(JSON.parse(String(fetchMock.mock.calls[1]![1]?.body))).toEqual({
      sessionId: summary.sessionId,
    });
    expect(JSON.parse(String(fetchMock.mock.calls[2]![1]?.body))).toEqual({
      sessionId: summary.sessionId,
    });
  });

  it("calls Tess entity routes, reads follow events, and resolves the active host URL", async () => {
    const follow = {
      activeHostId: "vps",
      urls: ["https://vps.tailnet.example", "https://vps.example.org"],
      generation: 2,
    };
    const pin = {
      hostId: "vps",
      reason: "keep it there",
      revision: 1,
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const migration = {
      migrationId: "migration-test",
      reason: "test move",
      sourceHostId: "imac",
      targetHostId: "vps",
      phase: "completed",
      generation: 2,
      sourceVersion: 3,
      targetVersion: 3,
      startedAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:01.000Z",
      completedAt: "2026-01-01T00:00:01.000Z",
      error: null,
    };
    const status = {
      localHostId: "imac",
      activeHostId: "vps",
      localRole: "standby",
      lease: null,
      pin,
      hosts: [],
      localStateVersion: 3,
      migration,
      follow,
    };
    const fetchMock = vi
      .fn<Fetch>()
      .mockResolvedValueOnce(Response.json(status))
      .mockResolvedValueOnce(Response.json({ hosts: [] }))
      .mockResolvedValueOnce(Response.json({ migration, status }))
      .mockResolvedValueOnce(Response.json({ pin, status }))
      .mockResolvedValueOnce(Response.json({ migrations: [], changes: [] }))
      .mockResolvedValueOnce(sseResponse([{ type: "follow", follow }]));
    const connection = prepared(bearer);

    await expect(getTessEntityStatus(connection, fetchMock)).resolves.toMatchObject({
      localHostId: "imac",
    });
    await expect(listTessEntityHosts(connection, fetchMock)).resolves.toEqual({ hosts: [] });
    await expect(
      moveTessEntityNow(connection, { targetHostId: "vps", reason: "test move" }, fetchMock),
    ).resolves.toMatchObject({ status: { follow } });
    await expect(
      setTessEntityPin(connection, { hostId: "vps", reason: "keep it there" }, fetchMock),
    ).resolves.toMatchObject({ pin: { hostId: "vps" } });
    await expect(getTessEntityLog(connection, fetchMock)).resolves.toEqual({
      migrations: [],
      changes: [],
    });
    const events = await streamTessEntityEvents({ prepared: connection, fetch: fetchMock });
    await expect(collect(events.events)).resolves.toEqual([{ type: "follow", follow }]);

    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      "https://tess.example.test/api/tess/entity/status",
      "https://tess.example.test/api/tess/entity/hosts",
      "https://tess.example.test/api/tess/entity/move",
      "https://tess.example.test/api/tess/entity/pin",
      "https://tess.example.test/api/tess/entity/log",
      "https://tess.example.test/api/tess/entity/events",
    ]);
    expect(JSON.parse(String(fetchMock.mock.calls[2]![1]?.body))).toEqual({
      targetHostId: "vps",
      reason: "test move",
    });
    expect(JSON.parse(String(fetchMock.mock.calls[3]![1]?.body))).toEqual({
      hostId: "vps",
      reason: "keep it there",
    });
    expect(resolveTessEntityFollowUrl(follow, "https://imac.example")).toBe(
      "https://vps.tailnet.example",
    );
    expect(resolveTessEntityFollowUrl(follow, "https://vps.example.org")).toBe(
      "https://vps.example.org",
    );
    expect(resolveTessEntityFollowUrl({ ...follow, activeHostId: null })).toBeNull();
    expect(resolveTessEntityFollowUrl({ ...follow, urls: [] })).toBeNull();
  });

  it("reads, grants, revokes, stops and follows this machine's caller devices", async () => {
    const state = {
      localDevice: {
        microphone: true,
        camera: true,
        touchId: false,
        platformPasskey: false,
        hardwarePasskey: false,
        screen: true,
        environmentId: "env-imac",
      },
      grants: [
        {
          hostEnvironmentId: "env-vps",
          hostLabel: "Tess VPS",
          operations: ["screen_observe"],
          grantedAt: "2026-12-04T00:00:00.000Z",
          updatedAt: "2026-12-04T00:00:00.000Z",
        },
      ],
      activeUses: [],
      recentAudit: [],
    };
    const fetchMock = vi
      .fn<Fetch>()
      .mockResolvedValueOnce(Response.json(state))
      .mockResolvedValueOnce(Response.json(state))
      .mockResolvedValueOnce(Response.json({ ...state, grants: [] }))
      .mockResolvedValueOnce(Response.json({ stopped: true }))
      .mockResolvedValueOnce(sseResponse([{ type: "state", reason: "snapshot", state }]))
      .mockResolvedValueOnce(Response.json({ grants: "not a list" }));
    const connection = prepared(bearer);

    await expect(getTessCallerDevices(connection, fetchMock)).resolves.toMatchObject({
      localDevice: { environmentId: "env-imac" },
    });
    await expect(
      grantTessCallerDevices(
        connection,
        { hostEnvironmentId: "env-vps", operations: ["screen_observe"] },
        fetchMock,
      ),
    ).resolves.toMatchObject({ grants: [{ hostEnvironmentId: "env-vps" }] });
    await expect(
      revokeTessCallerDevices(connection, { hostEnvironmentId: "env-vps" }, fetchMock),
    ).resolves.toMatchObject({ grants: [] });
    await expect(stopTessCallerDeviceUse(connection, "use-1", fetchMock)).resolves.toBe(true);
    const events = await streamTessCallerDeviceEvents({ prepared: connection, fetch: fetchMock });
    await expect(collect(events.events)).resolves.toEqual([
      { type: "state", reason: "snapshot", state },
    ]);
    await expect(getTessCallerDevices(connection, fetchMock)).rejects.toMatchObject({
      code: "invalid_response",
    });

    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      "https://tess.example.test/api/tess/caller-devices",
      "https://tess.example.test/api/tess/caller-devices/grant",
      "https://tess.example.test/api/tess/caller-devices/revoke",
      "https://tess.example.test/api/tess/caller-devices/stop",
      "https://tess.example.test/api/tess/caller-devices/events",
      "https://tess.example.test/api/tess/caller-devices",
    ]);
    expect(JSON.parse(String(fetchMock.mock.calls[3]![1]?.body))).toEqual({ useId: "use-1" });
  });
});
