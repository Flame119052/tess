import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { MuseSettings } from "../settings.ts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { vi } from "vite-plus/test";

import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
import type { MuseSdkHost } from "./sdk.ts";
import { COMPACT_SLASH_COMMAND } from "@t3tools/provider-core/server/snapshotProbe";
import { checkMuseProviderStatus } from "./status.ts";

const settings = Schema.decodeSync(MuseSettings);
const makeHost = (catalog: Record<string, unknown>) => {
  const host: MuseSdkHost = {
    initializeResult: { grantedCapabilities: [] },
    connection: {
      request: vi.fn(async () => catalog),
      command: vi.fn(async () => ({})),
      mintCommandId: () => "test-command",
      onNotification: () => {},
      onServerRequest: () => {},
      onProtocolError: () => {},
      closed: new Promise(() => {}),
    },
    exited: new Promise(() => {}),
    close: vi.fn(async () => {}),
  };
  return host;
};
const metaCatalog = {
  providerId: "meta",
  models: [
    {
      modelId: "muse-wonder-1.0",
      displayLabel: "muse-wonder-1.0",
      providerId: "meta",
      isDefault: true,
    },
    {
      modelId: "foreign-model",
      displayLabel: "Another provider",
      providerId: "another",
      isDefault: false,
    },
  ],
};

const fakeCli = (source = 'process.stdout.write("muse 1.0.3-R2198.1\\n");') =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "muse-status-test-" });
    return writeFakeCli({ directory, name: "muse", source });
  });

const pathEnvironment = () =>
  Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() === "PATH"));

it.layer(NodeServices.layer)("Muse status", (it) => {
  it.effect("does not expose CLI stderr or start an SDK host after a failed version check", () =>
    Effect.gen(function* () {
      const binaryPath = yield* fakeCli(
        'process.stderr.write("secret-test-value");process.exit(2);',
      );
      const createHost = vi.fn(async () => makeHost(metaCatalog));
      const snapshot = yield* checkMuseProviderStatus(
        settings({ enabled: true, binaryPath }),
        undefined,
        undefined,
        createHost,
      );
      expect(snapshot.installed).toBe(true);
      expect(snapshot.status).toBe("error");
      expect(snapshot.message).not.toContain("secret-test-value");
      expect(createHost).not.toHaveBeenCalled();
    }),
  );

  it.effect("names the mise install step when the version check fails through a mise shim", () =>
    Effect.gen(function* () {
      const binaryPath = yield* fakeCli(
        'process.stderr.write("mise ERROR tool muse is not installed");process.exit(2);',
      );
      const snapshot = yield* checkMuseProviderStatus(settings({ enabled: true, binaryPath }));
      expect(snapshot.installed).toBe(true);
      expect(snapshot.status).toBe("error");
      expect(snapshot.message).toContain("mise install muse");
      expect(snapshot.message).not.toContain("tool muse is not installed");
    }),
  );

  it.effect("discovers the Meta catalog without treating it as authentication proof", () =>
    Effect.gen(function* () {
      const binaryPath = yield* fakeCli();
      const host = makeHost(metaCatalog);
      const snapshot = yield* checkMuseProviderStatus(
        settings({ enabled: true, binaryPath, customModels: ["muse-custom"] }),
        undefined,
        undefined,
        async () => host,
      );
      expect(snapshot.status).toBe("ready");
      expect(snapshot.usageLimitsReportedDuringTurn).toBe(true);
      expect(snapshot.usageLimits).toBeUndefined();
      expect(snapshot.message).toBeUndefined();
      expect(snapshot.slashCommands).toEqual([COMPACT_SLASH_COMMAND]);
      expect(snapshot.auth).toEqual({ status: "unknown" });
      expect(snapshot.version).toBe("1.0.3-R2198.1");
      expect(snapshot.models.map((model) => model.slug)).toEqual([
        "muse-wonder-1.0",
        "muse-custom",
      ]);
      expect(snapshot.models.map((model) => model.name)).toEqual([
        "Muse Wonder 1.0",
        "muse-custom",
      ]);
      const descriptor = snapshot.models[0]?.capabilities?.optionDescriptors?.[0];
      expect(
        descriptor?.type === "select" && descriptor.options.map((option) => option.id),
      ).toEqual(["low", "medium", "high", "xhigh", "max"]);
      expect(host.connection.request).toHaveBeenCalledWith("model/list", {});
      expect(host.connection.command).not.toHaveBeenCalled();
      expect(host.close).toHaveBeenCalledOnce();
    }),
  );

  it.effect.each([1, 2])(
    "reports a definitive launcher sign-out with exit %s even when cached models are ready",
    (code) =>
      Effect.gen(function* () {
        const binaryPath = yield* fakeCli(`
const args = process.argv.slice(2);
if (args[0] === "usage") {
  process.stderr.write("muse usage: not logged in: run \`muse login\` first\\r\\n");
  process.exit(${code});
}
process.stdout.write("muse 1.4.28-R10562.1\\n");
`);
        const snapshot = yield* checkMuseProviderStatus(
          settings({ enabled: true, binaryPath }),
          undefined,
          undefined,
          async () => makeHost(metaCatalog),
          Effect.succeed(true),
        );
        expect(snapshot.installed).toBe(true);
        expect(snapshot.status).toBe("error");
        expect(snapshot.auth).toEqual({ status: "unauthenticated" });
        expect(snapshot.message).toBe(
          "Muse Code is installed but not signed in. Run `muse login` on this machine.",
        );
        expect(snapshot.usageLimits).toBeUndefined();
        expect(snapshot.models.map((model) => model.slug)).toEqual(["muse-wonder-1.0"]);
      }),
  );

  it.effect.each(["mint", "subscription"])(
    "normalizes a complete %s subscription allowance",
    (source) =>
      Effect.gen(function* () {
        const allowance = {
          schemaVersion: 1,
          allowance: {
            asOfMs: 1797160000000,
            source,
            tier: "Pro",
            weekly: { resetsAtMs: 1797206400000, usedPercent: 49 },
            window: { resetsAtMs: 1797172270000, usedPercent: 6 },
          },
          hint: null,
          reason: null,
        };
        const binaryPath = yield* fakeCli(`
const args = process.argv.slice(2);
if (args[0] === "usage") {
  const { appendFileSync } = await import("node:fs");
  appendFileSync(process.env.MUSE_USAGE_LOG, JSON.stringify({
    args,
    cwd: process.cwd(),
    instanceValue: process.env.MUSE_TEST_INSTANCE_VALUE ?? null,
    offline: process.env.MISE_OFFLINE ?? null,
  }) + "\\n");
  process.stdout.write(${JSON.stringify(JSON.stringify(allowance))});
  process.exit(0);
}
process.stdout.write("muse 1.4.28-R10562.1\\n");
`);
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = process.cwd();
        const logPath = path.join(path.dirname(binaryPath), "usage-invocations.jsonl");
        const snapshot = yield* checkMuseProviderStatus(
          settings({ enabled: true, binaryPath }),
          {
            ...pathEnvironment(),
            MUSE_USAGE_LOG: logPath,
            MUSE_TEST_INSTANCE_VALUE: "instance-value",
          },
          cwd,
          async () => makeHost(metaCatalog),
          Effect.succeed(true),
        );
        expect(snapshot.status).toBe("ready");
        expect(snapshot.auth).toEqual({ status: "authenticated", label: "Pro" });
        expect(snapshot.usageLimits).toEqual({
          checkedAt: "2026-12-13T11:06:40.000Z",
          windows: [
            {
              id: "session",
              kind: "session",
              label: "Session",
              usedPercent: 6,
              resetsAt: "2026-12-13T14:31:10.000Z",
            },
            {
              id: "weekly",
              kind: "weekly",
              label: "Weekly",
              usedPercent: 49,
              resetsAt: "2026-12-14T00:00:00.000Z",
              windowDurationMins: 10080,
            },
          ],
        });
        const invocations = yield* fileSystem.readFileString(logPath);
        expect(JSON.parse(invocations.trim())).toEqual({
          args: ["usage", "--json"],
          cwd,
          instanceValue: "instance-value",
          offline: "1",
        });
      }),
  );

  it.effect("does not read subscription status without a usage grant", () =>
    Effect.gen(function* () {
      const binaryPath = yield* fakeCli(`
if (process.argv[2] === "usage") {
  const { appendFileSync } = await import("node:fs");
  appendFileSync(process.env.MUSE_USAGE_LOG, "usage");
}
process.stdout.write("muse 1.4.28-R10562.1");
`);
      const fs = yield* FileSystem.FileSystem;
      const log = `${binaryPath}.log`;
      const snapshot = yield* checkMuseProviderStatus(
        settings({ enabled: true, binaryPath }),
        { ...pathEnvironment(), MUSE_USAGE_LOG: log },
        undefined,
        async () => makeHost(metaCatalog),
      );
      expect(snapshot.status).toBe("ready");
      expect(snapshot.auth.status).toBe("unknown");
      expect(yield* fs.exists(log)).toBe(false);
    }),
  );

  it.effect("skips the launcher sign-in probe for an explicitly configured META_API_KEY", () =>
    Effect.gen(function* () {
      const binaryPath = yield* fakeCli(`
const args = process.argv.slice(2);
if (args[0] === "usage") {
  const { appendFileSync } = await import("node:fs");
  appendFileSync(process.env.MUSE_USAGE_LOG, "usage\\n");
  process.stderr.write("muse usage: not logged in: run \`muse login\` first\\n");
  process.exit(1);
}
process.stdout.write("muse 1.4.28-R10562.1\\n");
`);
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const logPath = path.join(path.dirname(binaryPath), "usage-invocations.jsonl");
      const snapshot = yield* checkMuseProviderStatus(
        settings({ enabled: true, binaryPath }),
        {
          ...pathEnvironment(),
          META_API_KEY: "configured-key",
          MUSE_USAGE_LOG: logPath,
        },
        undefined,
        async () => makeHost(metaCatalog),
        Effect.succeed(true),
      );
      expect(snapshot.status).toBe("ready");
      expect(snapshot.auth).toEqual({ status: "unknown" });
      expect(snapshot.usageLimits).toBeUndefined();
      expect(yield* fileSystem.exists(logPath)).toBe(false);
    }),
  );

  it.effect(
    "treats a successful read with no usage data as missing data rather than a sign-out",
    () =>
      Effect.gen(function* () {
        const binaryPath = yield* fakeCli(`
const args = process.argv.slice(2);
if (args[0] === "usage") {
  process.stdout.write(${JSON.stringify(
    JSON.stringify({
      schemaVersion: 1,
      allowance: null,
      hint: "the server sent no usage data for this subscription; this can happen before your first use in a new window",
      reason: "server_sent_no_usage",
    }),
  )});
  process.exit(0);
}
process.stdout.write("muse 1.4.28-R10562.1\\n");
`);
        const snapshot = yield* checkMuseProviderStatus(
          settings({ enabled: true, binaryPath }),
          undefined,
          undefined,
          async () => makeHost(metaCatalog),
          Effect.succeed(true),
        );
        expect(snapshot.status).toBe("ready");
        // A successful read with no allowance says nothing about the subscription on its own.
        expect(snapshot.auth).toEqual({ status: "unknown" });
        expect(snapshot.usageLimits).toBeUndefined();
        expect(snapshot.message).toBeUndefined();
      }),
  );

  it.effect(
    "does not infer login from ambiguous, old-CLI, non-subscription, or malformed usage output",
    () =>
      Effect.gen(function* () {
        const subscriptionAllowance = {
          schemaVersion: 1,
          allowance: {
            asOfMs: 1797160000000,
            source: "subscription",
            tier: "Pro",
            weekly: { resetsAtMs: 1797206400000, usedPercent: 49 },
            window: { resetsAtMs: 1797172270000, usedPercent: 6 },
          },
          hint: null,
          reason: null,
        };
        const cases = [
          {
            name: "old CLI",
            exitCode: 2,
            stdout: "",
            stderr: "muse: unknown command usage with a secret-test-value\\n",
          },
          {
            name: "network failure",
            exitCode: 1,
            stdout: "",
            stderr: "network failed with a secret-test-value\\n",
          },
          {
            name: "malformed report",
            exitCode: 0,
            stdout: "not json",
            stderr: "",
          },
          {
            name: "sign-out signal on an otherwise successful usage read",
            exitCode: 0,
            stdout: JSON.stringify(subscriptionAllowance),
            stderr: "muse usage: not logged in: run `muse login` first",
          },
          {
            name: "unknown account source",
            exitCode: 0,
            stdout: JSON.stringify({
              ...subscriptionAllowance,
              allowance: { ...subscriptionAllowance.allowance, source: "other" },
            }),
            stderr: "",
          },
          {
            name: "API-key allowance",
            exitCode: 0,
            stdout: JSON.stringify({
              ...subscriptionAllowance,
              allowance: { ...subscriptionAllowance.allowance, source: "api_key" },
            }),
            stderr: "",
          },
          {
            name: "no allowance",
            exitCode: 0,
            stdout: JSON.stringify({ ...subscriptionAllowance, allowance: null, reason: "none" }),
            stderr: "",
          },
          {
            name: "conflicting sign-out",
            exitCode: 1,
            stdout: JSON.stringify(subscriptionAllowance),
            stderr: "muse usage: not logged in: run `muse login` first\\n",
          },
        ];
        for (const testCase of cases) {
          const binaryPath = yield* fakeCli(`
const args = process.argv.slice(2);
if (args[0] === "usage") {
  process.stdout.write(${JSON.stringify(testCase.stdout)});
  process.stderr.write(${JSON.stringify(testCase.stderr)});
  process.exit(${testCase.exitCode});
}
process.stdout.write("muse 1.4.28-R10562.1\\n");
`);
          const snapshot = yield* checkMuseProviderStatus(
            settings({ enabled: true, binaryPath }),
            undefined,
            undefined,
            async () => makeHost(metaCatalog),
            Effect.succeed(true),
          );
          expect(snapshot.status).toBe("ready");
          expect(snapshot.auth).toEqual({ status: "unknown" });
          expect(snapshot.usageLimits).toBeUndefined();
          expect(snapshot.message ?? "").not.toContain("secret-test-value");
        }
      }),
  );
});
