import {
  CALM_LOAD_GUARD_STATE,
  RunId,
  ThreadId,
  type LoadGuardState,
  type ServerConfig,
  type ServerConfigStreamEvent,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { describe, expect, it } from "vite-plus/test";

import {
  applyServerConfigProjection,
  expandServerConfigStreamEvent,
  reuseUnchanged,
  type ServerConfigProjection,
} from "./serverConfigProjection.ts";

describe("reuseUnchanged", () => {
  const provider = (checkedAt: string, skills: ReadonlyArray<string>) => ({
    instanceId: "claude",
    checkedAt,
    models: [{ slug: "opus", name: "Opus" }],
    skills: skills.map((name) => ({ name })),
  });

  it("takes the new value when keys or lengths change", () => {
    const previous = [provider("a", ["x"])];
    const next = reuseUnchanged(previous, [provider("a", ["x", "z"])]);
    expect(next[0]!.skills).toHaveLength(2);
    expect(next[0]!.models).toBe(previous[0]!.models);
    const dropped = reuseUnchanged({ a: 1, b: 2 }, { a: 1 });
    expect(dropped).toEqual({ a: 1 });
  });
});

describe("applyServerConfigProjection provider catalogs", () => {
  const provider = (fields: Record<string, unknown>) =>
    ({
      instanceId: "claude",
      checkedAt: "a",
      models: [],
      ...fields,
    }) as unknown as ServerConfig["providers"][number];
  const projection = (providers: ServerConfig["providers"]) =>
    Option.some({
      config: { providers } as unknown as ServerConfig,
      latestEvent: {} as ServerConfigStreamEvent,
      source: "cache" as const,
    });
  const apply = (current: ReturnType<typeof projection>, event: unknown) =>
    Option.getOrThrow(applyServerConfigProjection(current, event as ServerConfigStreamEvent)).config
      .providers[0]!;

  it("keeps held slash commands and skills when the server sends a digest in their place", () => {
    const slashCommands = [{ name: "compact" }];
    const skills = [{ name: "review", path: "/skills/review", enabled: true }];
    const held = provider({
      slashCommands,
      skills,
      catalogDigest: "d1",
      loadedCatalogDigest: "d1",
    });
    const sent = (fields: Record<string, unknown>) =>
      provider({ slashCommands: [], skills: [], catalogDigest: "d1", ...fields });

    const reconnected = apply(projection([held]), {
      type: "snapshot",
      config: { providers: [sent({ checkedAt: "b" })] },
    });
    expect(reconnected).toMatchObject({ checkedAt: "b", loadedCatalogDigest: "d1" });
    expect(reconnected.slashCommands).toBe(slashCommands);
    expect(reconnected.skills).toBe(skills);

    // A changed catalog keeps the stale lists; the old marker says they need a reload.
    const { slashCommands: _c, skills: _s, ...delta } = sent({ catalogDigest: "d2" });
    const changed = apply(projection([held]), {
      type: "providerStatusDeltas",
      payload: { providers: [delta] },
    });
    expect(changed).toMatchObject({ catalogDigest: "d2", loadedCatalogDigest: "d1" });
    expect(changed.skills).toBe(skills);

    // Lists cached before digests existed carry over without a marker.
    const legacy = apply(projection([provider({ slashCommands, skills })]), {
      type: "providerStatuses",
      payload: { providers: [sent({})] },
    });
    expect(legacy.slashCommands).toBe(slashCommands);
    expect(legacy.loadedCatalogDigest).toBeUndefined();
  });
});

describe("expandServerConfigStreamEvent", () => {
  it("puts profiled option descriptors back on a compact snapshot and a provider delta", () => {
    const effort = [{ id: "effort", label: "Effort", type: "boolean" }];
    const providers = [
      {
        instanceId: "claude",
        models: ["opus", "sonnet"].map((slug) => ({
          slug,
          capabilities: { optionProfileId: "p0" },
        })),
      },
    ];
    const modelCapabilityProfiles = { p0: effort };
    const expected = [
      {
        instanceId: "claude",
        models: ["opus", "sonnet"].map((slug) => ({
          slug,
          capabilities: { optionDescriptors: effort },
        })),
      },
    ];

    const snapshot = expandServerConfigStreamEvent({
      version: 1,
      type: "compactSnapshot",
      config: { providers, modelCapabilityProfiles },
    } as unknown as ServerConfigStreamEvent);
    expect(snapshot).toEqual({ version: 1, type: "snapshot", config: { providers: expected } });

    const delta = expandServerConfigStreamEvent({
      version: 1,
      type: "providerStatusDeltas",
      payload: { providers, modelCapabilityProfiles },
    } as unknown as ServerConfigStreamEvent);
    expect(delta).toEqual({
      version: 1,
      type: "providerStatusDeltas",
      payload: { providers: expected },
    });
  });
});

describe("applyServerConfigProjection load guard", () => {
  const busy: LoadGuardState = {
    enabled: true,
    level: "severe",
    reasons: ["memory"],
    held: [
      {
        threadId: ThreadId.make("thread:queued"),
        runId: RunId.make("run:queued"),
        since: 1,
        reason: "memory",
      },
    ],
  };
  const start = (): Option.Option<ServerConfigProjection> =>
    Option.some({
      config: { providers: [] } as unknown as ServerConfig,
      latestEvent: {} as ServerConfigStreamEvent,
      source: "live",
    });
  const update = (current: Option.Option<ServerConfigProjection>, payload: LoadGuardState) =>
    Option.getOrThrow(
      applyServerConfigProjection(current, {
        version: 1,
        type: "loadGuardUpdated",
        payload,
      }),
    );

  it("holds the queue while runs wait and drops it once nothing does", () => {
    const waiting = update(start(), busy);
    expect(waiting.config.loadGuard).toEqual(busy);
    const settled = update(Option.some(waiting), CALM_LOAD_GUARD_STATE);
    expect(settled.config.loadGuard).toBeUndefined();
  });

  it("keeps the same object for an unchanged queue so screens do not redraw", () => {
    const waiting = update(start(), busy);
    const again = update(Option.some(waiting), { ...busy, held: [...busy.held] });
    expect(again.config.loadGuard).toBe(waiting.config.loadGuard);
  });

  it("stays quiet when a calm machine reports calm again", () => {
    const current = start();
    const result = applyServerConfigProjection(current, {
      version: 1,
      type: "loadGuardUpdated",
      payload: CALM_LOAD_GUARD_STATE,
    });
    expect(result).toBe(current);
  });
});
