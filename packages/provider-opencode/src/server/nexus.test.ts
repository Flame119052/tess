import { NEXUS_DRIVER_KIND, ProviderInstanceId, type ModelSelection } from "@t3tools/contracts";
import type { ServerProviderDraft } from "@t3tools/provider-core/server/snapshotProbe";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import { assert, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import type * as Exit from "effect/Exit";
import { describe, expect } from "vite-plus/test";

import {
  NEXUS_AUTO_SLUG,
  evaluateNexusRoute,
  filterNexusSnapshot,
  guardNexusAdapter,
  guardNexusSession,
  guardNexusTextGeneration,
  isNexusAutoSlug,
  isNexusCatalogModel,
  nexusProbeEnvironment,
  nexusRouteBlockDetail,
  type NexusRouteVerdict,
  type NexusStatusCapture,
} from "./nexus.ts";

const selection = (model: string): ModelSelection =>
  ({ instanceId: ProviderInstanceId.make("nexus"), model }) as ModelSelection;

const allowed: Effect.Effect<NexusRouteVerdict> = Effect.succeed({ ok: true });
const exhausted: Effect.Effect<NexusRouteVerdict> = Effect.succeed({
  ok: false,
  reason: "plan-exhausted",
});

describe("Nexus Auto slug", () => {
  it.each(["nexus-fireworks/auto"])("accepts the exact Nexus Auto slug %j", (slug) => {
    expect(isNexusAutoSlug(slug)).toBe(true);
  });

  it.each([
    "fireworks-ai/auto",
    " nexus-fireworks/auto ",
    "foundry/auto",
    "nexus-fireworks/glm-latest",
    "nexus-fireworks/accounts/fireworks/routers/auto",
    "nexus-fireworks/auto/extra",
    "Nexus-Fireworks/auto",
    "nexus-fireworks/AUTO",
    "auto",
    "Default",
    "",
    "nexus-fireworks/",
    "/auto",
    "nexus-fireworks//auto",
  ])("rejects the non-Nexus slug %j", (slug) => {
    expect(isNexusAutoSlug(slug)).toBe(false);
  });

  it("rejects missing slugs", () => {
    expect(isNexusAutoSlug(undefined)).toBe(false);
    expect(isNexusAutoSlug(null)).toBe(false);
  });

  it("matches catalog entries by provider and model", () => {
    expect(isNexusCatalogModel({ providerID: "nexus-fireworks", id: "auto" })).toBe(true);
    expect(isNexusCatalogModel({ providerID: "nexus-fireworks", id: "glm-latest" })).toBe(false);
    expect(isNexusCatalogModel({ providerID: "fireworks-ai", id: "auto" })).toBe(false);
  });
});

describe("Nexus route verdict", () => {
  const nowMs = Date.parse("2026-12-21T00:00:00.000Z");
  const capture = (overrides: Partial<NexusStatusCapture>): NexusStatusCapture => ({
    auth: { signedIn: true },
    activeKeySource: "stored",
    keyExpiresAt: "2027-01-01T00:00:00.000Z",
    perHarness: [{ id: "opencode", enabled: true, keyCurrent: true, residencyCurrent: true }],
    ...overrides,
  });

  it("allows a stored, unexpired browser key with a current OpenCode harness", () => {
    expect(evaluateNexusRoute(capture({}), nowMs)).toEqual({ ok: true });
  });

  it.each([
    ["signed-out", capture({ auth: { signedIn: false } })],
    ["signed-out", capture({ auth: { signedIn: null } })],
    ["key-not-stored", capture({ activeKeySource: "platform" })],
    ["key-not-stored", capture({ activeKeySource: undefined })],
    ["key-expiry-unknown", capture({ keyExpiresAt: undefined })],
    ["key-expiry-unknown", capture({ keyExpiresAt: "" })],
    ["key-expiry-unknown", capture({ keyExpiresAt: "not-a-date" })],
    ["key-expired", capture({ keyExpiresAt: "2026-01-01T00:00:00.000Z" })],
    ["harness-not-enabled", capture({ perHarness: [] })],
    [
      "harness-not-enabled",
      capture({ perHarness: [{ id: "opencode", enabled: false, keyCurrent: true }] }),
    ],
    [
      "harness-key-stale",
      capture({ perHarness: [{ id: "opencode", enabled: true, keyCurrent: false }] }),
    ],
    ["harness-key-stale", capture({ perHarness: [{ id: "opencode", enabled: true }] })],
    [
      "residency-unsupported",
      capture({
        perHarness: [{ id: "opencode", enabled: true, keyCurrent: true, residencyCurrent: false }],
      }),
    ],
    ["residency-unsupported", capture({ unsupportedResidency: true })],
    ["residency-unsupported", capture({ unsupportedResidency: ["eu"] })],
    ["plan-exhausted", capture({ creditStanding: { status: "available", limit: "monthly" } })],
    ["plan-exhausted", capture({ creditStanding: { status: "depleted", limit: "session" } })],
  ] as const)("blocks as %s and grants nothing", (reason, snapshot) => {
    expect(evaluateNexusRoute(snapshot, nowMs)).toEqual({ ok: false, reason });
    expect(nexusRouteBlockDetail(reason)).not.toContain("http");
  });

  it("blocks on a malformed creditStanding instead of guessing", () => {
    expect(evaluateNexusRoute(capture({ creditStanding: { status: "unknown" } }), nowMs)).toEqual({
      ok: false,
      reason: "status-unreadable",
    });
  });

  it("strips ambient API credentials from the probe environment", () => {
    const env = nexusProbeEnvironment({
      PATH: "/usr/bin",
      HOME: "/home/example",
      FIREWORKS_API_KEY: "ambient-platform-key",
      ANTHROPIC_API_KEY: "ambient-anthropic-key",
      EXAMPLE_APIKEY: "ambient-generic-key",
    });
    expect(env.PATH).toBe("/usr/bin");
    expect(env.HOME).toBe("/home/example");
    expect(env.FIREWORKS_API_KEY).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.EXAMPLE_APIKEY).toBeUndefined();
  });
});

describe("Nexus snapshot filtering", () => {
  const draft = (overrides: Partial<ServerProviderDraft>): ServerProviderDraft =>
    ({
      enabled: true,
      installed: true,
      status: "ready",
      checkedAt: "2026-12-21T00:00:00.000Z",
      models: [
        { slug: "nexus-fireworks/auto", name: "Nexus Auto", isCustom: false, capabilities: null },
        { slug: "nexus-fireworks/glm-latest", name: "GLM", isCustom: false, capabilities: null },
        { slug: "fireworks-ai/auto", name: "Wrong route", isCustom: false, capabilities: null },
      ],
      slashCommands: [],
      skills: [],
      ...overrides,
    }) as unknown as ServerProviderDraft;

  it("keeps only Nexus Auto when the route allows spending", () => {
    const filtered = filterNexusSnapshot(draft({}), { ok: true });
    expect(filtered.models.map((model) => model.slug)).toEqual([NEXUS_AUTO_SLUG]);
    expect(filtered.status).toBe("ready");
  });

  it("never shows ready for an empty Nexus catalog even after sign-in", () => {
    const filtered = filterNexusSnapshot(draft({ models: [] }), { ok: true });
    expect(filtered.status).toBe("warning");
    expect(filtered.message).toContain("nexus opencode");
  });

  it("offers no models and warns when the route blocks spending", () => {
    const filtered = filterNexusSnapshot(draft({}), { ok: false, reason: "plan-exhausted" });
    expect(filtered.models).toEqual([]);
    expect(filtered.status).toBe("warning");
    expect(filtered.message).toContain(NEXUS_AUTO_SLUG);
  });

  it("leaves a non-ready snapshot's status alone when blocked", () => {
    const filtered = filterNexusSnapshot(draft({ status: "warning", models: [] }), {
      ok: false,
      reason: "signed-out",
    });
    expect(filtered.status).toBe("warning");
    expect(filtered.message).toBeUndefined();
  });
});

const fakeSession = () => {
  const calls: string[] = [];
  const record = (name: string) => (_input: unknown) =>
    Effect.sync(() => {
      calls.push(name);
    });
  const session = {
    startTurn: record("startTurn"),
    resumeTurn: record("resumeTurn"),
    compactThread: record("compactThread"),
    steerTurn: record("steerTurn"),
    applyModelSelection: record("applyModelSelection"),
    prepareCompaction: (_input: unknown) =>
      Effect.sync(() => {
        calls.push("prepareCompaction");
      }),
    forkThread: record("forkThread"),
  } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime;
  return { calls, session };
};

const expectProtocolFailure = (exit: Exit.Exit<unknown, unknown>) => {
  assert.strictEqual(exit._tag, "Failure");
  if (exit._tag === "Failure") {
    const error = Cause.squash(exit.cause);
    expect(error).toBeInstanceOf(ProviderAdapter.ProviderAdapterProtocolError);
    expect((error as ProviderAdapter.ProviderAdapterProtocolError).message).toContain(
      NEXUS_AUTO_SLUG,
    );
    expect((error as ProviderAdapter.ProviderAdapterProtocolError).message).not.toContain("http");
  }
};

describe("Nexus session guard", () => {
  it.effect("sends exact Nexus Auto only when the route verdict allows it", () =>
    Effect.gen(function* () {
      const { calls, session } = fakeSession();
      const guarded = guardNexusSession(NEXUS_DRIVER_KIND, session, allowed);
      yield* guarded.startTurn({ modelSelection: selection(NEXUS_AUTO_SLUG) } as never);
      yield* guarded.resumeTurn!({ modelSelection: selection(NEXUS_AUTO_SLUG) } as never);
      assert.deepEqual(calls, ["startTurn", "resumeTurn"]);
    }),
  );

  it.effect("refuses wrong slugs before the provider, even when the route allows spending", () =>
    Effect.gen(function* () {
      const { calls, session } = fakeSession();
      const guarded = guardNexusSession(NEXUS_DRIVER_KIND, session, allowed);
      for (const model of ["fireworks-ai/auto", "nexus-fireworks/glm-latest", "foundry/auto"]) {
        expectProtocolFailure(
          yield* Effect.exit(guarded.startTurn({ modelSelection: selection(model) } as never)),
        );
      }
      expectProtocolFailure(
        yield* Effect.exit(
          guarded.resumeTurn!({
            modelSelection: selection("nexus-fireworks/glm-latest"),
          } as never),
        ),
      );
      expectProtocolFailure(
        yield* Effect.exit(
          guarded.compactThread!({ modelSelection: selection("openai/gpt-5") } as never),
        ),
      );
      assert.deepEqual(calls, []);
    }),
  );

  it.effect("refuses the exact slug when the route verdict blocks spending", () =>
    Effect.gen(function* () {
      const { calls, session } = fakeSession();
      const guarded = guardNexusSession(NEXUS_DRIVER_KIND, session, exhausted);
      expectProtocolFailure(
        yield* Effect.exit(
          guarded.startTurn({ modelSelection: selection(NEXUS_AUTO_SLUG) } as never),
        ),
      );
      expectProtocolFailure(yield* Effect.exit(guarded.steerTurn({} as never)));
      expectProtocolFailure(
        yield* Effect.exit(
          guarded.applyModelSelection!({
            modelSelection: selection(NEXUS_AUTO_SLUG),
          } as never),
        ),
      );
      assert.deepEqual(calls, []);
    }),
  );

  it.effect("allows a steer reusing the turn model only when the route allows it", () =>
    Effect.gen(function* () {
      const { calls, session } = fakeSession();
      const guarded = guardNexusSession(NEXUS_DRIVER_KIND, session, allowed);
      yield* guarded.steerTurn({} as never);
      yield* guarded.steerTurn({ modelSelection: selection(NEXUS_AUTO_SLUG) } as never);
      expectProtocolFailure(
        yield* Effect.exit(
          guarded.steerTurn({
            modelSelection: selection("nexus-fireworks/glm-latest"),
          } as never),
        ),
      );
      assert.deepEqual(calls, ["steerTurn", "steerTurn"]);
    }),
  );

  it.effect("refuses session opens with a wrong slug or a blocking verdict", () =>
    Effect.gen(function* () {
      const adapter = (session: ProviderAdapter.ProviderAdapterV2SessionRuntime) =>
        ({
          instanceId: ProviderInstanceId.make("nexus"),
          driver: NEXUS_DRIVER_KIND,
          getCapabilities: () => Effect.die("unused"),
          planSelectionTransition: () => Effect.die("unused"),
          openSession: (_input: unknown) => Effect.succeed(session),
        }) as unknown as ProviderAdapter.ProviderAdapterV2["Service"];

      const wrong = fakeSession();
      const wrongGuarded = guardNexusAdapter(NEXUS_DRIVER_KIND, adapter(wrong.session), allowed);
      expectProtocolFailure(
        yield* Effect.exit(
          wrongGuarded.openSession({
            modelSelection: selection("nexus-fireworks/glm-latest"),
          } as never),
        ),
      );

      const blockedRun = fakeSession();
      const blockedGuarded = guardNexusAdapter(
        NEXUS_DRIVER_KIND,
        adapter(blockedRun.session),
        exhausted,
      );
      expectProtocolFailure(
        yield* Effect.exit(
          blockedGuarded.openSession({ modelSelection: selection(NEXUS_AUTO_SLUG) } as never),
        ),
      );
      assert.deepEqual(wrong.calls, []);
      assert.deepEqual(blockedRun.calls, []);

      const ok = fakeSession();
      const okGuarded = guardNexusAdapter(NEXUS_DRIVER_KIND, adapter(ok.session), allowed);
      const opened = yield* okGuarded.openSession({
        modelSelection: selection(NEXUS_AUTO_SLUG),
      } as never);
      expectProtocolFailure(
        yield* Effect.exit(
          opened.startTurn({ modelSelection: selection("fireworks-ai/auto") } as never),
        ),
      );
      assert.deepEqual(ok.calls, []);
    }),
  );
});

describe("Nexus text generation guard", () => {
  const fakeTextGeneration = () => {
    const calls: string[] = [];
    const succeed = (name: string) => (_input: unknown) =>
      Effect.sync(() => {
        calls.push(name);
        return {};
      });
    const inner = {
      generateCommitMessage: succeed("generateCommitMessage"),
      generatePrContent: succeed("generatePrContent"),
      generateBranchName: succeed("generateBranchName"),
      generateThreadTitle: succeed("generateThreadTitle"),
      generateReviewGuide: succeed("generateReviewGuide"),
      generateTranscriptionPostProcessing: succeed("generateTranscriptionPostProcessing"),
    } as unknown as ProviderTextGeneration;
    return { calls, inner };
  };

  it.effect("delegates exact Nexus Auto only when the route allows spending", () =>
    Effect.gen(function* () {
      const { calls, inner } = fakeTextGeneration();
      const guarded = guardNexusTextGeneration(inner, allowed);
      yield* guarded.generateBranchName({
        modelSelection: selection(NEXUS_AUTO_SLUG),
      } as never);
      const wrongSlug = yield* Effect.exit(
        guarded.generateThreadTitle({
          modelSelection: selection("nexus-fireworks/glm-latest"),
        } as never),
      );
      assert.strictEqual(wrongSlug._tag, "Failure");
      assert.deepEqual(calls, ["generateBranchName"]);

      const blockedText = fakeTextGeneration();
      const blockedGuarded = guardNexusTextGeneration(blockedText.inner, exhausted);
      const refused = yield* Effect.exit(
        blockedGuarded.generateCommitMessage({
          modelSelection: selection(NEXUS_AUTO_SLUG),
        } as never),
      );
      assert.strictEqual(refused._tag, "Failure");
      assert.deepEqual(blockedText.calls, []);
    }),
  );
});
