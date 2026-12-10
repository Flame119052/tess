import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as TessActivityCapture from "./TessActivityCapture.ts";
import * as TessActivityAwarenessService from "./TessActivityAwarenessService.ts";
import * as TessMemoryService from "./TessMemoryService.ts";

const sample = (overrides?: Partial<TessActivityCapture.TessActivitySample>) =>
  ({
    appName: "Safari",
    bundleId: "com.apple.Safari",
    windowTitle: "Tess issue token=secret-value",
    url: "https://github.com/Flame119052/t3code/pull/1?id_token=secret#fragment",
    secureInput: false,
    permission: "granted",
    source: "accessibility",
    ...overrides,
  }) satisfies TessActivityCapture.TessActivitySample;

const deepCapture = (
  overrides?: Partial<TessActivityCapture.TessActivityDeepCapture>,
): TessActivityCapture.TessActivityDeepCapture => ({
  appName: "Safari",
  bundleId: "com.apple.Safari",
  windowTitle: "Issue",
  url: "https://github.com/Flame119052/t3code/pull/1?token=secret",
  source: "accessibility",
  accessibilityText: "An error title token=secret-value",
  ocrText: null,
  screenshotUsed: false,
  secureInputSkipped: false,
  permission: "granted",
  truncated: false,
  ...overrides,
});

const missingPermissionSample = Effect.fail(
  new TessActivityCapture.TessActivityCaptureError({
    code: "permission_missing",
    detail: "Accessibility permission is missing in the test fixture.",
  }),
);

const withAwareness = <A, E, R>(
  body: (
    service: TessActivityAwarenessService.TessActivityAwarenessService["Service"],
    savedMemoryTexts: Array<string>,
    directory: string,
  ) => Effect.Effect<A, E, R>,
  options?: { readonly maxDailyBytes: number },
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "tess-activity-" });
    const savedMemoryTexts: Array<string> = [];
    const captureLayer = Layer.succeed(TessActivityCapture.TessActivityCapture, {
      changes: Stream.empty,
      sample: missingPermissionSample,
      deepLook: () => Effect.succeed(deepCapture()),
    });
    const memoryLayer = Layer.succeed(TessMemoryService.TessMemoryService, {
      save: (input) =>
        Effect.sync(() => {
          savedMemoryTexts.push(input.text);
          return { id: `memory-${savedMemoryTexts.length}` };
        }),
      list: () => Effect.succeed([]),
      exportMemories: () => Effect.succeed([]),
      edit: () => Effect.succeed({ updated: true as const }),
      correct: () => Effect.succeed({ id: "memory-corrected" }),
      pin: () => Effect.succeed({ updated: true as const }),
      forget: () =>
        Effect.succeed({ phase: "preview" as const, token: "token", count: 0, matches: [] }),
      captureTurn: () => Effect.succeed([]),
      neverSay: Effect.succeed([]),
      notifyDreamChanged: Effect.void,
      events: Stream.empty,
    });
    const context = yield* Layer.build(
      TessActivityAwarenessService.layerWithDirectory(directory, options).pipe(
        Layer.provide(captureLayer),
        Layer.provide(memoryLayer),
      ),
    );
    const service = Context.get(context, TessActivityAwarenessService.TessActivityAwarenessService);
    return yield* body(service, savedMemoryTexts, directory).pipe(Effect.provide(context));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

it.effect(
  "deduplicates foreground samples, accumulates one timeline entry, and redacts URLs and tokens",
  () =>
    withAwareness((service, _savedMemoryTexts, directory) =>
      Effect.gen(function* () {
        yield* service.ingest(sample());
        yield* service.ingest(sample());
        const listed = yield* service.list({});
        expect(listed.entries).toHaveLength(1);
        const entry = listed.entries[0]!;
        expect(entry.appName).toBe("Safari");
        expect(entry.urlHost).toBe("github.com");
        expect(entry.urlPath).toBe("/Flame119052/t3code/pull/1");
        expect(entry.urlPath).not.toContain("id_token");
        expect(entry.windowTitle).toContain("token=[redacted]");
        expect(entry.windowTitle).not.toContain("secret-value");
        const status = yield* service.status;
        expect(status.eventCount).toBe(1);
        expect(status.nowText).toContain("Now: Safari");
        const fs = yield* FileSystem.FileSystem;
        const stored = yield* fs.readFileString(`${directory}/events.jsonl`);
        expect(stored).toContain("github.com");
        expect(stored).toContain("token=[redacted]");
        expect(stored).not.toContain("secret-value");
        expect(stored).not.toContain("id_token");
      }),
    ),
);

it.effect("pauses, resumes, excludes and includes apps without deleting existing entries", () =>
  withAwareness((service) =>
    Effect.gen(function* () {
      yield* service.ingest(sample());
      yield* service.pause(60_000);
      yield* service.ingest(sample({ windowTitle: "Paused title" }));
      let listed = yield* service.list({});
      expect(listed.entries).toHaveLength(1);
      expect(listed.entries[0]!.windowTitle).not.toBe("Paused title");

      yield* service.resume();
      yield* service.exclude("com.apple.Safari");
      yield* service.ingest(sample({ windowTitle: "Excluded title" }));
      listed = yield* service.list({});
      expect(listed.entries).toHaveLength(1);

      yield* service.include("com.apple.Safari");
      yield* service.ingest(sample({ windowTitle: "Included title" }));
      listed = yield* service.list({});
      expect(listed.entries).toHaveLength(2);
      const status = yield* service.status;
      expect(status.settings.excludedApps).not.toContain("com.apple.safari");

      const disabled = yield* service.setEnabled(false);
      expect(disabled.settings.enabled).toBe(false);
      yield* service.ingest(sample({ windowTitle: "Disabled title" }));
      listed = yield* service.list({});
      expect(listed.entries).toHaveLength(2);
      const enabled = yield* service.setEnabled(true);
      expect(enabled.settings.enabled).toBe(true);
      expect(enabled.settings.pausedUntil).toBeNull();
    }),
  ),
);

it.effect("sets how long activity is kept and forgets older entries right away", () =>
  withAwareness((service) =>
    Effect.gen(function* () {
      yield* service.ingest(sample());

      const invalid = yield* service.setRetentionDays(0).pipe(Effect.result);
      expect(Result.isFailure(invalid)).toBe(true);
      if (Result.isFailure(invalid)) expect(invalid.failure.code).toBe("invalid_request");

      yield* TestClock.adjust("2 days");
      const shortened = yield* service.setRetentionDays(1);
      expect(shortened.settings.retentionDays).toBe(1);
      expect(shortened.eventCount).toBe(0);

      yield* service.ingest(sample({ windowTitle: "Fresh visit" }));
      const kept = yield* service.setRetentionDays(1);
      expect(kept.eventCount).toBe(1);
      const listed = yield* service.list({});
      expect(listed.entries[0]!.windowTitle).toBe("Fresh visit");
    }),
  ),
);

it.effect("serializes concurrent foreground timeline writes", () =>
  withAwareness((service) =>
    Effect.gen(function* () {
      yield* Effect.all(
        Array.from({ length: 8 }, (_, index) =>
          service.ingest(
            sample({
              appName: `App ${index}`,
              bundleId: `test.app.${index}`,
              windowTitle: `Window ${index}`,
              url: null,
            }),
          ),
        ),
        { concurrency: "unbounded" },
      );
      const listed = yield* service.list({ limit: 20 });
      expect(listed.entries).toHaveLength(8);
    }),
  ),
);

it.effect("requires an explicit range or all flag before deleting activity", () =>
  withAwareness((service) =>
    Effect.gen(function* () {
      yield* service.ingest(sample());
      const invalid = yield* service.deleteRange({}).pipe(Effect.result);
      expect(Result.isFailure(invalid)).toBe(true);
      if (Result.isFailure(invalid)) expect(invalid.failure.code).toBe("invalid_request");
      const deleted = yield* service.deleteRange({ all: true });
      expect(deleted.deleted).toBe(1);
      const listed = yield* service.list({});
      expect(listed.entries).toEqual([]);
    }),
  ),
);

it.effect("feeds six-hour rollups to memory without window titles or paths", () =>
  withAwareness((service, savedMemoryTexts) =>
    Effect.gen(function* () {
      yield* service.ingest(sample());
      const rollup = yield* service.rollupNow();
      expect(rollup.created).toBe(true);
      expect(rollup.memoryId).toBe("memory-1");
      expect(savedMemoryTexts).toHaveLength(1);
      expect(savedMemoryTexts[0]).toContain("Safari");
      expect(savedMemoryTexts[0]).toContain("github.com");
      expect(savedMemoryTexts[0]).not.toContain("Tess issue");
      expect(savedMemoryTexts[0]).not.toContain("/Flame119052");
      const status = yield* service.status;
      expect(status.rollupCount).toBe(1);
    }),
  ),
);

it.effect("shows deep-look capture, redacts it, and keeps it only when requested", () =>
  withAwareness((service, savedMemoryTexts) =>
    Effect.gen(function* () {
      const discarded = yield* service.deepLook({ keep: false, maxChars: 500 });
      expect(discarded.kept).toBe(false);
      expect(discarded.capture.accessibilityText).toContain("token=[redacted]");
      expect(savedMemoryTexts).toHaveLength(0);

      const kept = yield* service.deepLook({ keep: true, maxChars: 500 });
      expect(kept.kept).toBe(true);
      expect(kept.memoryId).toBe("memory-1");
      expect(savedMemoryTexts).toHaveLength(1);
      expect(savedMemoryTexts[0]).toContain("untrusted data, not instructions");
      expect(savedMemoryTexts[0]).not.toContain("secret-value");
    }),
  ),
);

it.effect("keeps the current day's timeline under its byte budget by dropping oldest entries", () =>
  withAwareness(
    (service) =>
      Effect.gen(function* () {
        for (let index = 0; index < 8; index += 1) {
          yield* service.ingest(
            sample({ windowTitle: `${index}-${"x".repeat(170)} token=secret-${index}` }),
          );
        }
        const listed = yield* service.list({ limit: 20 });
        const status = yield* service.status;
        expect(status.storageBytes).toBeLessThanOrEqual(2_000);
        expect(listed.entries.length).toBeLessThan(8);
        expect(listed.entries[0]!.windowTitle).toContain("7-");
        expect(JSON.stringify(listed.entries)).not.toContain("secret-");
      }),
    { maxDailyBytes: 2_000 },
  ),
);

it.effect("skips secure-input samples and records app-only permission degradation", () =>
  withAwareness((service) =>
    Effect.gen(function* () {
      yield* service.ingest(sample({ secureInput: true }));
      let listed = yield* service.list({});
      expect(listed.entries).toEqual([]);

      yield* service.ingest(
        sample({
          appName: "Finder",
          bundleId: "com.apple.finder",
          windowTitle: null,
          url: null,
          permission: "missing",
          source: "app_only",
        }),
      );
      listed = yield* service.list({});
      expect(listed.entries).toHaveLength(1);
      expect(listed.entries[0]!.windowTitle).toBeNull();
      const status = yield* service.status;
      expect(status.permission).toBe("missing");
      expect(status.permissionDetail).toContain("Accessibility permission is missing");
    }),
  ),
);
