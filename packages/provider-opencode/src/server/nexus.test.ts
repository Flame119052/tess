import {
  NEXUS_DRIVER_KIND,
  ProviderDriverKind,
  ProviderInstanceId,
  type ModelSelection,
  type ServerProviderModel,
} from "@t3tools/contracts";
import type { ServerProviderDraft } from "@t3tools/provider-core/server/snapshotProbe";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import { assert, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import type * as Exit from "effect/Exit";
import { describe, expect } from "vite-plus/test";

import {
  OPENCODE_CATALOG_SCOPE,
  OPEN_DESIGN_CATALOG_SCOPE,
  filterCatalogModels,
  isModelSlugInScope,
  scopeCatalogDraft,
  type CatalogScopedDraft,
} from "./catalogScope.ts";
import {
  evaluateNexusRoute,
  filterNexusSnapshot,
  guardScopedAdapter,
  guardScopedSession,
  guardScopedTextGeneration,
  isNexusCatalogModel,
  isNexusModelSlug,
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
const signedOut: Effect.Effect<NexusRouteVerdict> = Effect.succeed({
  ok: false,
  reason: "signed-out",
});

const NESTED = "nexus-fireworks/accounts/fireworks/routers/glm-5";
const NEXUS_MODELS = ["nexus-fireworks/auto", "nexus-fireworks/glm-latest", NESTED];

describe("Nexus model slug", () => {
  it.each([
    "nexus-fireworks/auto",
    "nexus-fireworks/glm-latest",
    NESTED,
    "nexus-fireworks/accounts/fireworks/models/deepseek-v3.2/fast",
    "nexus-fireworks/AUTO",
    "nexus-fireworks/auto/extra",
  ])("accepts every model under the exact provider ID %j", (slug) => {
    expect(isNexusModelSlug(slug)).toBe(true);
  });

  it.each([
    "fireworks-ai/auto",
    "foundry/auto",
    "opencode/big-pickle",
    "opencode-go/big-pickle",
    "opendesign/vendor/fixture",
    "anthropic/claude-sonnet",
    " nexus-fireworks/auto",
    "auto",
    "Default",
    "",
    "nexus-fireworks/",
    "nexus-fireworks//auto",
    "nexus-fireworks",
    "/auto",
  ])("rejects the out-of-scope slug %j", (slug) => {
    expect(isNexusModelSlug(slug)).toBe(false);
  });

  it("rejects missing slugs", () => {
    expect(isNexusModelSlug(undefined)).toBe(false);
    expect(isNexusModelSlug(null)).toBe(false);
  });

  it("matches catalog entries by provider ID and a non-empty model ID", () => {
    expect(isNexusCatalogModel({ providerID: "nexus-fireworks", id: "auto" })).toBe(true);
    expect(isNexusCatalogModel({ providerID: "nexus-fireworks", id: "glm-latest" })).toBe(true);
    expect(
      isNexusCatalogModel({
        providerID: "nexus-fireworks",
        id: "accounts/fireworks/routers/glm-5",
      }),
    ).toBe(true);
    expect(isNexusCatalogModel({ providerID: "nexus-fireworks", id: "" })).toBe(false);
    expect(isNexusCatalogModel({ providerID: "nexus-fireworks", id: "   " })).toBe(false);
    expect(isNexusCatalogModel({ providerID: "fireworks-ai", id: "auto" })).toBe(false);
    expect(isNexusCatalogModel({ providerID: "opencode", id: "big-pickle" })).toBe(false);
  });
});

describe("cross-provider catalog scopes", () => {
  const catalogModel = (providerID: string, id: string) => ({ providerID, id, name: id });
  const mixedCatalog = [
    catalogModel("nexus-fireworks", "auto"),
    catalogModel("nexus-fireworks", "accounts/fireworks/routers/glm-5"),
    catalogModel("nexus-fireworks", ""),
    catalogModel("opencode", "big-pickle"),
    catalogModel("opencode-go", "glm-5.1"),
    catalogModel("opencode-go", "models/deepseek-v4"),
    catalogModel("opendesign", "vendor/fixture"),
    catalogModel("fireworks-ai", "auto"),
    catalogModel("anthropic", "claude-sonnet"),
  ];
  const slugsOf = (models: ReadonlyArray<{ providerID: string; id: string }>) =>
    models.map((model) => `${model.providerID}/${model.id}`);

  it("keeps only opencode and opencode-go models for standard OpenCode", () => {
    expect(slugsOf(filterCatalogModels(OPENCODE_CATALOG_SCOPE, mixedCatalog))).toEqual([
      "opencode/big-pickle",
      "opencode-go/glm-5.1",
      "opencode-go/models/deepseek-v4",
    ]);
    expect(isModelSlugInScope(OPENCODE_CATALOG_SCOPE, "opencode-go/glm-5.1")).toBe(true);
    expect(isModelSlugInScope(OPENCODE_CATALOG_SCOPE, "nexus-fireworks/auto")).toBe(false);
    expect(isModelSlugInScope(OPENCODE_CATALOG_SCOPE, "unscoped-custom")).toBe(false);
  });

  it("keeps only its own provider for OpenDesign", () => {
    expect(slugsOf(filterCatalogModels(OPEN_DESIGN_CATALOG_SCOPE, mixedCatalog))).toEqual([
      "opendesign/vendor/fixture",
    ]);
    expect(isModelSlugInScope(OPEN_DESIGN_CATALOG_SCOPE, "opendesign/vendor/fixture")).toBe(true);
    expect(isModelSlugInScope(OPEN_DESIGN_CATALOG_SCOPE, "opencode/big-pickle")).toBe(false);
    expect(isModelSlugInScope(OPEN_DESIGN_CATALOG_SCOPE, "opendesign/")).toBe(false);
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

const entry = (slug: string, isCustom = false): ServerProviderModel => ({
  slug,
  name: slug,
  isCustom,
  capabilities: null,
});

const MIXED_MODELS: Array<ServerProviderModel> = [
  ...NEXUS_MODELS.map((slug) => entry(slug)),
  entry("fireworks-ai/auto"),
  entry("opencode/big-pickle"),
  entry("opencode-go/deepseek-v4"),
  entry("anthropic/claude-sonnet"),
  entry("opendesign/vendor/fixture"),
  entry("my-unscoped-custom", true),
];

describe("Nexus snapshot scoping", () => {
  const draft = (overrides: Partial<ServerProviderDraft>): ServerProviderDraft =>
    ({
      enabled: true,
      installed: true,
      status: "ready",
      checkedAt: "2026-12-21T00:00:00.000Z",
      models: MIXED_MODELS,
      slashCommands: [],
      skills: [],
      ...overrides,
    }) as unknown as ServerProviderDraft;

  it("keeps every Nexus model unchanged when the route allows spending", () => {
    const filtered = filterNexusSnapshot(draft({}), { ok: true });
    expect(filtered.models.map((model) => model.slug)).toEqual(NEXUS_MODELS);
    expect(filtered.status).toBe("ready");
  });

  it("preserves listed Nexus models but warns when the route blocks spending", () => {
    const filtered = filterNexusSnapshot(draft({}), { ok: false, reason: "plan-exhausted" });
    expect(filtered.models.map((model) => model.slug)).toEqual(NEXUS_MODELS);
    expect(filtered.status).toBe("warning");
    expect(filtered.message).toContain("exhausted");
    expect(filtered.message).not.toContain("http");
  });

  it("never shows ready for an empty Nexus catalog even after sign-in", () => {
    const filtered = filterNexusSnapshot(draft({ models: [] }), { ok: true });
    expect(filtered.models).toEqual([]);
    expect(filtered.status).toBe("warning");
    expect(filtered.message).toContain("nexus opencode");
  });

  it("explains the block instead of setup when an empty catalog is also blocked", () => {
    const filtered = filterNexusSnapshot(draft({ models: [entry("opencode/big-pickle")] }), {
      ok: false,
      reason: "signed-out",
    });
    expect(filtered.models).toEqual([]);
    expect(filtered.status).toBe("warning");
    expect(filtered.message).toContain("not signed in");
  });

  it("scopes workspaceModels exactly like models, in both verdicts", () => {
    const workspaceDraft: CatalogScopedDraft = {
      status: "ready",
      models: MIXED_MODELS,
      workspaceModels: [
        entry(NESTED),
        entry("opencode/big-pickle"),
        entry("unscoped-custom", true),
      ],
    };
    for (const verdict of [{ ok: true } as const, { ok: false, reason: "signed-out" } as const]) {
      const filtered = filterNexusSnapshot(workspaceDraft, verdict);
      expect(filtered.models.map((model) => model.slug)).toEqual(NEXUS_MODELS);
      expect(filtered.workspaceModels?.map((model) => model.slug)).toEqual([NESTED]);
    }
    const noWorkspace: CatalogScopedDraft = { status: "ready", models: MIXED_MODELS };
    expect(filterNexusSnapshot(noWorkspace, { ok: true }).workspaceModels).toBeUndefined();
  });

  it("leaves a non-ready snapshot's status alone when blocked", () => {
    const filtered = filterNexusSnapshot(draft({ status: "warning", models: [] }), {
      ok: false,
      reason: "signed-out",
    });
    expect(filtered.status).toBe("warning");
    expect(filtered.message).toBeUndefined();
  });

  it("still scopes models on a non-ready snapshot without touching its message", () => {
    const filtered = filterNexusSnapshot(
      draft({ status: "warning", message: "OpenCode is unavailable." }),
      { ok: false, reason: "signed-out" },
    );
    expect(filtered.models.map((model) => model.slug)).toEqual(NEXUS_MODELS);
    expect(filtered.status).toBe("warning");
    expect(filtered.message).toBe("OpenCode is unavailable.");
  });
});

describe("standard and OpenDesign draft scoping", () => {
  it("keeps only opencode and opencode-go models, scoped customs included", () => {
    const scoped = scopeCatalogDraft(OPENCODE_CATALOG_SCOPE, {
      status: "ready",
      models: [
        ...MIXED_MODELS,
        entry("opencode-go/models/deepseek-v4"),
        entry("opencode/my-custom", true),
        entry("nexus-fireworks/my-custom", true),
      ],
      workspaceModels: [entry("opencode/big-pickle"), entry(NESTED)],
    } satisfies CatalogScopedDraft);
    expect(scoped.models.map((model) => model.slug)).toEqual([
      "opencode/big-pickle",
      "opencode-go/deepseek-v4",
      "opencode-go/models/deepseek-v4",
      "opencode/my-custom",
    ]);
    expect(scoped.workspaceModels?.map((model) => model.slug)).toEqual(["opencode/big-pickle"]);
    expect(scoped.status).toBe("ready");
  });

  it("warns when a ready standard catalog has nothing in scope", () => {
    const draft: CatalogScopedDraft = {
      status: "ready",
      models: [entry("nexus-fireworks/auto"), entry("anthropic/claude-sonnet")],
    };
    const scoped = scopeCatalogDraft(OPENCODE_CATALOG_SCOPE, draft);
    expect(scoped.models).toEqual([]);
    expect(scoped.status).toBe("warning");
    expect(scoped.message).toContain("opencode-go");
  });

  it("keeps only OpenDesign models and warns when none remain", () => {
    const scoped = scopeCatalogDraft(OPEN_DESIGN_CATALOG_SCOPE, {
      status: "ready",
      models: MIXED_MODELS,
    } satisfies CatalogScopedDraft);
    expect(scoped.models.map((model) => model.slug)).toEqual(["opendesign/vendor/fixture"]);
    const emptyDraft: CatalogScopedDraft = {
      status: "ready",
      models: [entry("opencode/big-pickle")],
    };
    const empty = scopeCatalogDraft(OPEN_DESIGN_CATALOG_SCOPE, emptyDraft);
    expect(empty.status).toBe("warning");
    expect(empty.message).toContain("OpenDesign");
  });

  it("scopes a non-ready draft without touching its status or message", () => {
    const scoped = scopeCatalogDraft(OPENCODE_CATALOG_SCOPE, {
      status: "error",
      message: "OpenCode could not load its model list.",
      models: [entry("opencode/big-pickle"), entry("unscoped-custom", true)],
    } satisfies CatalogScopedDraft);
    expect(scoped.models.map((model) => model.slug)).toEqual(["opencode/big-pickle"]);
    expect(scoped.status).toBe("error");
    expect(scoped.message).toBe("OpenCode could not load its model list.");
  });
});

const fakeSession = () => {
  const calls: Array<string> = [];
  const record = (name: string) => (input: unknown) =>
    Effect.sync(() => {
      const model = (input as { readonly modelSelection?: { readonly model?: string } } | undefined)
        ?.modelSelection?.model;
      calls.push(model === undefined ? name : `${name}:${model}`);
    });
  const session = {
    startTurn: record("startTurn"),
    resumeTurn: record("resumeTurn"),
    compactThread: record("compactThread"),
    steerTurn: record("steerTurn"),
    applyModelSelection: record("applyModelSelection"),
    prepareCompaction: record("prepareCompaction"),
    forkThread: record("forkThread"),
  } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime;
  return { calls, session };
};

const expectProtocolFailure = (exit: Exit.Exit<unknown, unknown>, needle: string) => {
  assert.strictEqual(exit._tag, "Failure");
  if (exit._tag === "Failure") {
    const error = Cause.squash(exit.cause);
    expect(error).toBeInstanceOf(ProviderAdapter.ProviderAdapterProtocolError);
    expect((error as ProviderAdapter.ProviderAdapterProtocolError).message).toContain(needle);
    expect((error as ProviderAdapter.ProviderAdapterProtocolError).message).not.toContain("http");
  }
};

describe("Nexus session guard", () => {
  it.effect("sends every in-scope Nexus model unchanged when the route allows it", () =>
    Effect.gen(function* () {
      const { calls, session } = fakeSession();
      const guarded = guardScopedSession(NEXUS_DRIVER_KIND, session, allowed);
      yield* guarded.startTurn({ modelSelection: selection("nexus-fireworks/auto") } as never);
      yield* guarded.startTurn({
        modelSelection: selection("nexus-fireworks/glm-latest"),
      } as never);
      yield* guarded.resumeTurn!({ modelSelection: selection(NESTED) } as never);
      yield* guarded.compactThread!({
        modelSelection: selection("nexus-fireworks/glm-latest"),
      } as never);
      yield* guarded.forkThread!({ modelSelection: selection(NESTED) } as never);
      assert.deepEqual(calls, [
        "startTurn:nexus-fireworks/auto",
        "startTurn:nexus-fireworks/glm-latest",
        `resumeTurn:${NESTED}`,
        "compactThread:nexus-fireworks/glm-latest",
        `forkThread:${NESTED}`,
      ]);
    }),
  );

  it.effect(
    "refuses out-of-scope slugs before the provider, even when the route allows spending",
    () =>
      Effect.gen(function* () {
        const { calls, session } = fakeSession();
        const guarded = guardScopedSession(NEXUS_DRIVER_KIND, session, allowed);
        for (const model of [
          "fireworks-ai/auto",
          "opencode/big-pickle",
          "opencode-go/deepseek-v4",
          "anthropic/claude-sonnet",
          "opendesign/vendor/fixture",
          "my-unscoped-custom",
          "Default",
        ]) {
          expectProtocolFailure(
            yield* Effect.exit(guarded.startTurn({ modelSelection: selection(model) } as never)),
            "nexus-fireworks",
          );
        }
        expectProtocolFailure(
          yield* Effect.exit(
            guarded.resumeTurn!({ modelSelection: selection("opencode/big-pickle") } as never),
          ),
          "nexus-fireworks",
        );
        expectProtocolFailure(
          yield* Effect.exit(
            guarded.compactThread!({ modelSelection: selection("openai/gpt-5") } as never),
          ),
          "nexus-fireworks",
        );
        assert.deepEqual(calls, []);
      }),
  );

  it.effect("refuses in-scope models when the route verdict blocks spending", () =>
    Effect.gen(function* () {
      const { calls, session } = fakeSession();
      const guarded = guardScopedSession(NEXUS_DRIVER_KIND, session, exhausted);
      expectProtocolFailure(
        yield* Effect.exit(guarded.startTurn({ modelSelection: selection(NESTED) } as never)),
        "Nexus models",
      );
      expectProtocolFailure(yield* Effect.exit(guarded.steerTurn({} as never)), "Nexus models");
      expectProtocolFailure(
        yield* Effect.exit(
          guarded.applyModelSelection!({
            modelSelection: selection("nexus-fireworks/auto"),
          } as never),
        ),
        "Nexus models",
      );
      const signedOutRun = fakeSession();
      const signedOutGuarded = guardScopedSession(
        NEXUS_DRIVER_KIND,
        signedOutRun.session,
        signedOut,
      );
      expectProtocolFailure(
        yield* Effect.exit(
          signedOutGuarded.startTurn({
            modelSelection: selection("nexus-fireworks/auto"),
          } as never),
        ),
        "not signed in",
      );
      assert.deepEqual(calls, []);
      assert.deepEqual(signedOutRun.calls, []);
    }),
  );

  it.effect("allows a steer reusing the turn model only when the route allows it", () =>
    Effect.gen(function* () {
      const { calls, session } = fakeSession();
      const guarded = guardScopedSession(NEXUS_DRIVER_KIND, session, allowed);
      yield* guarded.steerTurn({} as never);
      yield* guarded.steerTurn({ modelSelection: selection(NESTED) } as never);
      expectProtocolFailure(
        yield* Effect.exit(
          guarded.steerTurn({ modelSelection: selection("opencode/big-pickle") } as never),
        ),
        "nexus-fireworks",
      );
      assert.deepEqual(calls, ["steerTurn", `steerTurn:${NESTED}`]);
    }),
  );

  it.effect("refuses session opens with an out-of-scope slug or a blocking verdict", () =>
    Effect.gen(function* () {
      const adapter = (session: ProviderAdapter.ProviderAdapterV2SessionRuntime) =>
        ({
          instanceId: ProviderInstanceId.make("nexus"),
          driver: NEXUS_DRIVER_KIND,
          getCapabilities: () => Effect.die("unused"),
          planSelectionTransition: () => Effect.die("unused"),
          openSession: (_input: unknown) => Effect.succeed(session),
        }) as unknown as ProviderAdapter.ProviderAdapterV2["Service"];

      for (const scope of [OPENCODE_CATALOG_SCOPE, OPEN_DESIGN_CATALOG_SCOPE]) {
        const stale = fakeSession();
        const guarded = guardScopedAdapter(
          ProviderDriverKind.make(scope.key),
          adapter(stale.session),
          allowed,
          scope,
        );
        expectProtocolFailure(
          yield* Effect.exit(guarded.openSession({ modelSelection: selection(NESTED) } as never)),
          "another provider",
        );
        const active = yield* guarded.openSession({
          modelSelection: selection(scope.key + "/from-catalog"),
        } as never);
        expectProtocolFailure(
          yield* Effect.exit(active.startTurn({ modelSelection: selection(NESTED) } as never)),
          "another provider",
        );
        assert.deepEqual(stale.calls, []);
      }
      const wrong = fakeSession();
      const wrongGuarded = guardScopedAdapter(NEXUS_DRIVER_KIND, adapter(wrong.session), allowed);
      expectProtocolFailure(
        yield* Effect.exit(
          wrongGuarded.openSession({ modelSelection: selection("opencode/big-pickle") } as never),
        ),
        "nexus-fireworks",
      );

      const blockedRun = fakeSession();
      const blockedGuarded = guardScopedAdapter(
        NEXUS_DRIVER_KIND,
        adapter(blockedRun.session),
        exhausted,
      );
      expectProtocolFailure(
        yield* Effect.exit(
          blockedGuarded.openSession({ modelSelection: selection(NESTED) } as never),
        ),
        "Nexus models",
      );
      assert.deepEqual(wrong.calls, []);
      assert.deepEqual(blockedRun.calls, []);

      const ok = fakeSession();
      const okGuarded = guardScopedAdapter(NEXUS_DRIVER_KIND, adapter(ok.session), allowed);
      const opened = yield* okGuarded.openSession({ modelSelection: selection(NESTED) } as never);
      yield* opened.startTurn({ modelSelection: selection("nexus-fireworks/glm-latest") } as never);
      expectProtocolFailure(
        yield* Effect.exit(
          opened.startTurn({ modelSelection: selection("fireworks-ai/auto") } as never),
        ),
        "nexus-fireworks",
      );
      assert.deepEqual(ok.calls, ["startTurn:nexus-fireworks/glm-latest"]);
    }),
  );
});

describe("Nexus text generation guard", () => {
  const fakeTextGeneration = () => {
    const calls: Array<string> = [];
    const succeed = (name: string) => (input: unknown) =>
      Effect.sync(() => {
        const model = (
          input as { readonly modelSelection?: { readonly model?: string } } | undefined
        )?.modelSelection?.model;
        calls.push(model === undefined ? name : `${name}:${model}`);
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

  it.effect("delegates in-scope Nexus models unchanged only when the route allows spending", () =>
    Effect.gen(function* () {
      const { calls, inner } = fakeTextGeneration();
      for (const scope of [OPENCODE_CATALOG_SCOPE, OPEN_DESIGN_CATALOG_SCOPE]) {
        const standard = guardScopedTextGeneration(inner, allowed, scope);
        assert.strictEqual(
          (yield* Effect.exit(
            standard.generateThreadTitle({ modelSelection: selection(NESTED) } as never),
          ))._tag,
          "Failure",
        );
      }
      const guarded = guardScopedTextGeneration(inner, allowed);
      yield* guarded.generateBranchName({
        modelSelection: selection("nexus-fireworks/glm-latest"),
      } as never);
      yield* guarded.generateThreadTitle({ modelSelection: selection(NESTED) } as never);
      const wrongSlug = yield* Effect.exit(
        guarded.generateThreadTitle({ modelSelection: selection("opencode/big-pickle") } as never),
      );
      assert.strictEqual(wrongSlug._tag, "Failure");
      assert.deepEqual(calls, [
        "generateBranchName:nexus-fireworks/glm-latest",
        `generateThreadTitle:${NESTED}`,
      ]);

      const blockedText = fakeTextGeneration();
      const blockedGuarded = guardScopedTextGeneration(blockedText.inner, exhausted);
      const refused = yield* Effect.exit(
        blockedGuarded.generateCommitMessage({ modelSelection: selection(NESTED) } as never),
      );
      assert.strictEqual(refused._tag, "Failure");
      assert.deepEqual(blockedText.calls, []);
    }),
  );
});
