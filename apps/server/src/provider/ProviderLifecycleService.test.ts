import { assert, describe, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import {
  executeRemovalSteps,
  ownedCodexShadowPath,
  removalSteps,
  sharedRuntimeEntries,
  usesManagedRuntime,
} from "./ProviderLifecycleService.ts";

const plan = (overrides: Partial<Parameters<typeof removalSteps>[0]> = {}) =>
  removalSteps({
    canSignOut: false,
    signOut: false,
    canRemoveInstall: false,
    uninstall: false,
    sharedRuntime: false,
    acpManagedAgentId: undefined,
    hasOwnedData: false,
    ...overrides,
  });

describe("ProviderLifecycleService.removalSteps", () => {
  it("always removes the settings, and nothing else by default", () => {
    assert.deepEqual(plan(), ["remove-settings"]);
  });

  it("signs out before it removes the settings that hold the login", () => {
    assert.deepEqual(plan({ canSignOut: true, signOut: true }), ["sign-out", "remove-settings"]);
  });

  it("removes a CLI it installed before the settings that choose it", () => {
    assert.deepEqual(plan({ canRemoveInstall: true, uninstall: true }), [
      "uninstall-install",
      "remove-settings",
    ]);
  });

  it("leaves a CLI that another enabled instance still runs", () => {
    assert.deepEqual(plan({ canRemoveInstall: true, uninstall: true, sharedRuntime: true }), [
      "remove-settings",
    ]);
  });

  it("removes an ACP managed binary only after the instance that references it", () => {
    assert.deepEqual(plan({ acpManagedAgentId: "cline", uninstall: true }), [
      "remove-settings",
      "remove-managed-binary",
    ]);
  });

  it("leaves an ACP managed binary when the user did not ask to uninstall", () => {
    assert.deepEqual(plan({ acpManagedAgentId: "cline" }), ["remove-settings"]);
  });

  it("deletes local data last, and only when the user asked for it", () => {
    assert.deepEqual(plan({ uninstall: true, hasOwnedData: true }), [
      "remove-settings",
      "delete-local-data",
    ]);
    assert.deepEqual(plan({ hasOwnedData: true }), ["remove-settings"]);
  });

  it("leaves owned data another instance still shares through the managed runtime", () => {
    assert.deepEqual(plan({ uninstall: true, hasOwnedData: true, sharedRuntime: true }), [
      "remove-settings",
    ]);
  });

  it("ignores options that do not apply on this machine", () => {
    assert.deepEqual(plan({ signOut: true, uninstall: true }), ["remove-settings"]);
  });
});

describe("ProviderLifecycleService.executeRemovalSteps", () => {
  it.effect("keeps going after a failed uninstall so the provider still leaves the list", () =>
    Effect.gen(function* () {
      const seen: string[] = [];
      const local = yield* executeRemovalSteps(["uninstall-install", "remove-settings"], (step) => {
        seen.push(step);
        return step === "uninstall-install"
          ? Effect.fail({ detail: "The CLI is in use." })
          : Effect.succeed({ outcome: "done" as const });
      });
      assert.deepEqual(seen, ["uninstall-install", "remove-settings"]);
      assert.deepEqual(
        local.steps.map((step) => [step.step, step.outcome]),
        [
          ["uninstall-install", "failed"],
          ["remove-settings", "done"],
        ],
      );
      assert.equal(local.steps[0]?.detail, "The CLI is in use.");
      assert.isFalse(local.uninstalled);
      assert.isTrue(local.removedFromSettings);
    }),
  );

  it.effect(
    "stops after failed settings removal instead of deleting data for a live provider",
    () =>
      Effect.gen(function* () {
        const seen: string[] = [];
        const local = yield* executeRemovalSteps(
          ["uninstall-install", "remove-settings", "delete-local-data"],
          (step) => {
            seen.push(step);
            return step === "remove-settings"
              ? Effect.fail({ detail: "The settings file is read-only." })
              : Effect.succeed({ outcome: "done" as const });
          },
        );
        assert.deepEqual(seen, ["uninstall-install", "remove-settings"]);
        assert.deepEqual(local.steps[2], {
          step: "delete-local-data",
          outcome: "skipped",
          detail: "The provider settings could not be removed, so this step did not run.",
        });
        assert.isFalse(local.removedFromSettings);
        assert.isFalse(local.deletedLocalData);
      }),
  );

  it.effect("keeps a skipped step distinct from a finished one", () =>
    Effect.gen(function* () {
      const local = yield* executeRemovalSteps(
        ["remove-settings", "remove-managed-binary"],
        (step) =>
          Effect.succeed(
            step === "remove-managed-binary"
              ? {
                  outcome: "skipped" as const,
                  detail: "Another instance still uses this agent's managed binary.",
                }
              : { outcome: "done" as const },
          ),
      );
      assert.deepEqual(
        local.steps.map((step) => [step.step, step.outcome]),
        [
          ["remove-settings", "done"],
          ["remove-managed-binary", "skipped"],
        ],
      );
      assert.isFalse(local.uninstalled);
    }),
  );

  it.effect("runs nothing when the settings file cannot be written", () =>
    Effect.gen(function* () {
      const seen: string[] = [];
      const local = yield* executeRemovalSteps(
        ["sign-out", "uninstall-install", "remove-settings", "delete-local-data"],
        (step) => {
          seen.push(step);
          return Effect.succeed({ outcome: "done" as const });
        },
        "The settings file is read-only, so nothing was changed.",
      );
      assert.deepEqual(seen, []);
      assert.deepEqual(local.steps, [
        {
          step: "sign-out",
          outcome: "skipped",
          detail: "The settings file is read-only, so nothing was changed.",
        },
        {
          step: "uninstall-install",
          outcome: "skipped",
          detail: "The settings file is read-only, so nothing was changed.",
        },
        {
          step: "remove-settings",
          outcome: "failed",
          detail: "The settings file is read-only, so nothing was changed.",
        },
        {
          step: "delete-local-data",
          outcome: "skipped",
          detail: "The settings file is read-only, so nothing was changed.",
        },
      ]);
      assert.isFalse(local.removedFromSettings);
      assert.isFalse(local.signedOut);
    }),
  );
});

describe("ProviderLifecycleService.usesManagedRuntime", () => {
  const driver = (value: string) => ProviderDriverKind.make(value);
  it("counts only an instance that runs the downloaded runtime", () => {
    assert.isTrue(
      usesManagedRuntime({ driver: driver("codex"), config: { setupMode: "managed" } }),
    );
    assert.isFalse(
      usesManagedRuntime({ driver: driver("codex"), config: { setupMode: "existing" } }),
    );
    assert.isFalse(usesManagedRuntime({ driver: driver("codex"), config: {} }));
    assert.isTrue(usesManagedRuntime({ driver: driver("antigravity"), config: {} }));
    assert.isFalse(
      usesManagedRuntime({
        driver: driver("antigravity"),
        config: { binaryPath: "/usr/local/bin/agy" },
      }),
    );
    assert.isFalse(usesManagedRuntime({ driver: driver("claudeAgent"), config: {} }));
  });
});

describe("ProviderLifecycleService.ownedCodexShadowPath", () => {
  const stateDir = "/state";
  const base = {
    instanceId: ProviderInstanceId.make("codex_work"),
    configuredShadowHomePath: undefined,
    mode: "authOverlay" as const,
    effectiveHomePath: "/state/providers/codex/codex_work/shadow",
    stateDir,
    otherHomePaths: [],
  };

  it("deletes the shadow home Tess created for a non-default instance", () => {
    assert.equal(ownedCodexShadowPath(base), base.effectiveHomePath);
  });

  it("leaves the built-in Codex home and direct installs alone", () => {
    assert.isUndefined(
      ownedCodexShadowPath({ ...base, instanceId: ProviderInstanceId.make("codex") }),
    );
    assert.isUndefined(ownedCodexShadowPath({ ...base, mode: "direct" }));
  });

  it("does not delete a hand-picked shadow home outside the state directory", () => {
    assert.isUndefined(
      ownedCodexShadowPath({
        ...base,
        configuredShadowHomePath: "/home/owner/.codex-work",
        effectiveHomePath: "/home/owner/.codex-work",
      }),
    );
  });

  it("deletes a hand-picked shadow home inside the state directory", () => {
    assert.equal(
      ownedCodexShadowPath({
        ...base,
        configuredShadowHomePath: "/state/codex-work",
        effectiveHomePath: "/state/codex-work",
      }),
      "/state/codex-work",
    );
  });

  it("leaves a shadow home another instance resolves to", () => {
    assert.isUndefined(
      ownedCodexShadowPath({
        ...base,
        otherHomePaths: ["/state/providers/codex/codex_work/shadow/"],
      }),
    );
  });

  it("compares real paths, so a symlink out of the state directory is left alone", () => {
    assert.isUndefined(
      ownedCodexShadowPath({
        ...base,
        configuredShadowHomePath: "/state/codex-work",
        effectiveHomePath: "/state/codex-work",
        realPaths: new Map([
          ["/state/codex-work", "/home/owner/.codex-work"],
          ["/state", "/state"],
        ]),
      }),
    );
  });

  it("lists a disabled sibling that still uses the same managed runtime", () => {
    const codex = ProviderDriverKind.make("codex");
    const instanceId = ProviderInstanceId.make("codex_work");
    const disabledId = ProviderInstanceId.make("codex_off");
    const otherId = ProviderInstanceId.make("codex_own");
    const shared = sharedRuntimeEntries({
      instance: { instanceId, driver: codex, config: { setupMode: "managed" } },
      candidates: [
        { instanceId, driverKind: codex, displayName: "Work" },
        { instanceId: disabledId, driverKind: codex, displayName: "Paused" },
        { instanceId: otherId, driverKind: codex, displayName: "Own CLI" },
      ],
      configured: {
        [instanceId]: { driver: codex, config: { setupMode: "managed" } },
        [disabledId]: { driver: codex, enabled: false, config: { setupMode: "managed" } },
        [otherId]: { driver: codex, config: { setupMode: "existing" } },
      },
    });
    assert.deepEqual(shared, [{ instanceId: disabledId, driver: codex, displayName: "Paused" }]);
  });

  it("leaves an auto shadow home whose symlink leads outside the state directory", () => {
    assert.isUndefined(
      ownedCodexShadowPath({
        ...base,
        realPaths: new Map([
          [base.effectiveHomePath, "/home/owner/.codex"],
          [stateDir, stateDir],
        ]),
      }),
    );
  });

  it("recognizes another instance's home through a symlink to the same directory", () => {
    assert.isUndefined(
      ownedCodexShadowPath({
        ...base,
        otherHomePaths: ["/state/other/shadow"],
        realPaths: new Map([
          [base.effectiveHomePath, "/shared/codex"],
          ["/state/other/shadow", "/shared/codex"],
        ]),
      }),
    );
  });
});
