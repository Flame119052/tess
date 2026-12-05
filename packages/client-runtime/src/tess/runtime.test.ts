import { EnvironmentId } from "@t3tools/contracts";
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
  deleteTessRuntimeSession,
  dismissTessRuntimeLiveActivity,
  dismissTessRuntimeProactiveSuggestion,
  editTessRuntimeMemory,
  evaluateTessRuntimeProactive,
  forgetTessRuntimeMemory,
  getTessRuntimeLiveActivity,
  getTessRuntimeProfile,
  getTessRuntimeRiskPolicy,
  getTessRuntimeStatus,
  interpretTessSessionReply,
  listTessRuntimeMemories,
  listTessRuntimeProactiveSuggestions,
  listTessRuntimeSessions,
  maintainTessRuntimeSession,
  pinTessRuntimeMemory,
  previewTessRuntimeContext,
  readTessRuntimeSession,
  requestPinsSessionOpen,
  respondToTessRuntimeSession,
  resetTessRuntimeProfile,
  restoreTessRuntimeLiveActivity,
  restoreTessRuntimeProactiveSuggestion,
  saveTessRuntimeMemory,
  setTessRuntimeLiveActivityEnabled,
  streamTessRuntimeLiveActivityEvents,
  streamTessRuntimeMemoryEvents,
  streamTessRuntimeProfileEvents,
  streamTessRuntimeProactiveEvents,
  streamTessRuntimeSessionEvents,
  streamTessRuntimeSessionArchiveEvents,
  streamTessRuntimeTurn,
  updateTessRuntimeProfile,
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
      );
    const connection = prepared(bearer);

    await expect(
      listTessRuntimeMemories(connection, { query: "Lira" }, fetchMock),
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

    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      "https://tess.example.test/api/tess/runtime/memory?query=Lira",
      "https://tess.example.test/api/tess/runtime/memory",
      "https://tess.example.test/api/tess/runtime/memory/edit",
      "https://tess.example.test/api/tess/runtime/memory/pin",
      "https://tess.example.test/api/tess/runtime/memory/forget",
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
