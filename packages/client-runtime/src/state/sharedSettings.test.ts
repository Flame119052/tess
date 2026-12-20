import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  SharedSettingsRevisions,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import {
  filterSharedServerPatch,
  filterSharedServerReplay,
  planSharedSettingsReplay,
  splitSharedServerPatch,
  supportsSharedSettingsSync,
  type SharedSettingRevision,
} from "./sharedSettings.ts";

it("accepts legacy revisions and only bounded, causally concurrent rivals", () => {
  const valid = Schema.is(SharedSettingsRevisions);
  const legacy = { origin: "a", timestamp: 1, home: true, clock: { a: 1 } };
  const rival = { origin: "b", timestamp: 2, home: false, clock: { b: 1 }, value: 14 };
  const current = { ...legacy, clock: { a: 1, b: 1 }, editClock: { a: 1 }, rivals: [rival] };
  const record = (revision: unknown) => ({ sidebarAutoSettleAfterDays: revision });
  expect(valid(record(legacy))).toBe(true);
  expect(valid(record(current))).toBe(true);
  expect(valid(record({ ...current, editClock: undefined }))).toBe(false);
  expect(valid(record({ ...current, rivals: [rival, rival] }))).toBe(false);
  expect(valid(record({ ...current, rivals: [{ ...rival, clock: { a: 1, b: 1 } }] }))).toBe(false);
  expect(valid(record({ ...current, rivals: [{ ...rival, clock: { b: 2 } }] }))).toBe(false);
  expect(valid({ worktreesDirectory: legacy })).toBe(false);
});

it("does not replay a schema-decoded stale edit after a newer reset", () => {
  const decode = Schema.decodeUnknownSync(SharedSettingsRevisions);
  const snapshot = (sequence: number, value: number) => ({
    patch: { sidebarAutoSettleAfterDays: value },
    revisions: decode({
      sidebarAutoSettleAfterDays: {
        origin: "host",
        timestamp: sequence,
        home: true,
        clock: { host: sequence },
        editClock: { host: sequence },
      },
    }),
  });
  expect(planSharedSettingsReplay(snapshot(1, 14), snapshot(2, 7))).toEqual({});
});

it("shares a usage limit visibility choice with other environments", () => {
  const value = { qoder: { "other:qoder-add-on-credits": "shown" as const } };
  expect(splitSharedServerPatch({ usageLimitWindowVisibility: value })).toEqual({
    sharedPatch: { usageLimitWindowVisibility: value },
    localPatch: {},
  });
  const revision = {
    origin: "home",
    timestamp: 5,
    home: true,
    clock: { home: 5 },
    editClock: { home: 5 },
  };
  expect(
    planSharedSettingsReplay(
      {
        patch: { usageLimitWindowVisibility: value },
        revisions: { usageLimitWindowVisibility: revision },
      },
      { patch: { usageLimitWindowVisibility: {} }, revisions: {} },
    ),
  ).toEqual({ usageLimitWindowVisibility: value });
});

it("replays an offline edit on reconnect without echoing it or copying local paths", () => {
  const { sharedPatch, localPatch } = splitSharedServerPatch({
    sidebarAutoSettleAfterDays: 7,
    worktreesDirectory: "/foreign-machine/worktrees",
  });
  expect(localPatch).toEqual({ worktreesDirectory: "/foreign-machine/worktrees" });
  expect(supportsSharedSettingsSync({ connection: { phase: "offline" }, serverConfig: null })).toBe(
    false,
  );
  expect(supportsSharedSettingsSync({ connection: { phase: "connected" }, serverConfig: {} })).toBe(
    true,
  );

  const edit = { origin: "home-a", timestamp: 10, clock: { "home-a": 1 }, home: true };
  const source = { patch: sharedPatch, revisions: { sidebarAutoSettleAfterDays: edit } };
  const target = { patch: {}, revisions: {} };
  expect(planSharedSettingsReplay(source, target)).toEqual(sharedPatch);
  expect(planSharedSettingsReplay(source, source)).toEqual({});
  expect(
    planSharedSettingsReplay({ ...source, patch: { ...sharedPatch, ...localPatch } }, target),
  ).toEqual(sharedPatch);
  expect(planSharedSettingsReplay(target, source)).toEqual({});
});

it("prefers causal edits, then home priority and newest concurrent edit", () => {
  const home = { origin: "a", timestamp: 10, clock: { a: 1 }, home: true };
  const other = { origin: "b", timestamp: 20, clock: { b: 1 }, home: false };
  const snapshot = (revision: SharedSettingRevision, value: number) => ({
    patch: { sidebarAutoSettleAfterDays: value },
    revisions: { sidebarAutoSettleAfterDays: revision },
  });
  expect(planSharedSettingsReplay(snapshot(home, 7), snapshot(other, 14))).toEqual({
    sidebarAutoSettleAfterDays: 7,
  });
  expect(planSharedSettingsReplay(snapshot(other, 14), snapshot(home, 7))).toEqual({
    sidebarAutoSettleAfterDays: 14,
  });
  expect(
    planSharedSettingsReplay(snapshot({ ...other, home: true }, 14), snapshot(home, 7)),
  ).toEqual({
    sidebarAutoSettleAfterDays: 14,
  });
  expect(
    planSharedSettingsReplay(snapshot({ ...other, clock: { a: 1, b: 1 } }, 14), snapshot(home, 7)),
  ).toEqual({
    sidebarAutoSettleAfterDays: 14,
  });
  expect(
    planSharedSettingsReplay(snapshot({ ...other, clock: { a: 1, b: 1 } }, 0), snapshot(home, 7)),
  ).toEqual({
    sidebarAutoSettleAfterDays: 0,
  });
  const homeMerged = { ...home, clock: { a: 1, b: 1 } };
  const otherMerged = { ...other, clock: { a: 1, b: 1 } };
  expect(planSharedSettingsReplay(snapshot(homeMerged, 7), snapshot(otherMerged, 14))).toEqual({
    sidebarAutoSettleAfterDays: 7,
  });
  expect(planSharedSettingsReplay(snapshot(otherMerged, 14), snapshot(homeMerged, 7))).toEqual({
    sidebarAutoSettleAfterDays: 14,
  });
  expect(planSharedSettingsReplay(snapshot(homeMerged, 7), snapshot(homeMerged, 7))).toEqual({});
  expect(planSharedSettingsReplay(snapshot(other, 7), snapshot(home, 7))).toEqual({
    sidebarAutoSettleAfterDays: 7,
  });
});

describe("filterSharedServerPatch", () => {
  it("does not replay model rivals that are unavailable on the receiving machine", () => {
    const a = ProviderInstanceId.make("model_a");
    const b = ProviderInstanceId.make("model_b");
    const instance = { driver: ProviderDriverKind.make("codex"), enabled: true };
    const source = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: { [a]: instance, [b]: instance },
    };
    const target = { ...DEFAULT_SERVER_SETTINGS, providerInstances: { [a]: instance } };
    const patch = { textGenerationModelSelection: { instanceId: a, model: "a", options: [] } };
    const revisions = {
      textGenerationModelSelection: {
        origin: "a",
        timestamp: 1,
        home: true,
        clock: { a: 1, b: 1 },
        editClock: { a: 1 },
        rivals: [
          {
            origin: "b",
            timestamp: 2,
            home: false,
            clock: { b: 1 },
            value: { instanceId: b, model: "b", options: [] },
          },
        ],
      },
    };
    expect(filterSharedServerReplay(patch, revisions, target, source)).toEqual({});
  });
  it.each(["missing", "disabled", "different-driver", "enabled"] as const)(
    "shares a custom model only when its target provider is enabled (%s)",
    (availability) => {
      const instanceId = ProviderInstanceId.make("codex_personal");
      const selection = {
        instanceId,
        model: "gpt-5.6-luna",
        options: [{ id: "reasoningEffort", value: "low" }],
      };
      const instance = {
        driver: ProviderDriverKind.make(
          availability === "different-driver" ? "claudeAgent" : "codex",
        ),
        enabled: availability !== "disabled",
        config: {},
      };
      const settings = {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: availability === "missing" ? {} : { [instanceId]: instance },
      };
      const patch = { sidebarAutoSettleAfterDays: 7, textGenerationModelSelection: selection };
      const sourceSettings = {
        ...settings,
        providerInstances: {
          [instanceId]: { ...instance, driver: ProviderDriverKind.make("codex"), enabled: true },
        },
      };
      expect(filterSharedServerPatch(patch, settings, sourceSettings)).toEqual(
        availability === "enabled" ? patch : { sidebarAutoSettleAfterDays: 7 },
      );
    },
  );
});
