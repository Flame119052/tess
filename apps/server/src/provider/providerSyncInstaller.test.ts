// oxlint-disable effecttsgo/node-builtin-import -- temp-home fixtures use node fs directly.
import { describe, expect, it } from "@effect/vitest";
import { ProviderDriverKind, type ProviderInstanceConfig } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { providerSyncEntryFor } from "./providerCredentialMap.ts";
import type { ManagedPeerCliDriver } from "./managedPeerCli.ts";
import {
  detectProviderBinary,
  makeNodeProviderCredentialFs,
  type ProviderCredentialFs,
  type ProviderSyncPaths,
} from "./providerCredentialSync.ts";
import {
  makeProviderSyncInstaller,
  resolveProviderInstall,
  type ProviderInstallHooks,
  type ResolvedProviderInstall,
} from "./providerSyncInstaller.ts";

const fs = makeNodeProviderCredentialFs("linux");

const tempDir = (): string =>
  NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "provider-install-"));

const cleanup = (dir: string): void => {
  NodeFS.rmSync(dir, { recursive: true, force: true });
};

const writeExecutable = (path: string): void => {
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  NodeFS.writeFileSync(path, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
};

const pathsFor = (
  root: string,
  overrides: Partial<ProviderSyncPaths & { readonly pathEnv?: string }> = {},
): ProviderSyncPaths & { readonly pathEnv?: string } => ({
  homeDir: NodePath.join(root, "home"),
  baseDir: NodePath.join(root, "t3"),
  platform: "linux",
  username: "krish",
  env: {},
  ...overrides,
});

/** Only executables under the test root count, so a CLI installed on this machine never leaks in. */
const rootedFs = (root: string): ProviderCredentialFs => ({
  ...fs,
  isExecutableFile: (path) => path.startsWith(root) && fs.isExecutableFile(path),
  hasExecutableUnder: (dir, names) => dir.startsWith(root) && fs.hasExecutableUnder(dir, names),
});

const recordingHooks = (
  runCommand: (argv: ReadonlyArray<string>) => Effect.Effect<boolean>,
  runManagedPeerCli: (driver: ManagedPeerCliDriver) => Effect.Effect<boolean> = () =>
    Effect.die(new Error("unexpected peer CLI install")),
) => {
  const seen: Array<ReadonlyArray<string>> = [];
  const managedRuns: Array<string> = [];
  const hooks: ProviderInstallHooks = {
    runCommand: (argv) => {
      seen.push(argv);
      return runCommand(argv);
    },
    runTessManaged: () => Effect.die(new Error("unexpected managed install")),
    runAcpRegistry: () => Effect.die(new Error("unexpected registry install")),
    runManagedPeerCli: (driver) => {
      managedRuns.push(driver);
      return runManagedPeerCli(driver);
    },
  };
  return { hooks, seen, managedRuns };
};

const resolveFor = (
  entry: ReturnType<typeof providerSyncEntryFor>,
  hooks: ProviderInstallHooks,
  instance?: ProviderInstanceConfig,
  agentId?: string,
): ResolvedProviderInstall | null => resolveProviderInstall({ entry, instance, agentId, hooks });

const withInstaller = <A, E, R>(
  root: string,
  use: (
    installer: Effect.Success<ReturnType<typeof makeProviderSyncInstaller>>,
  ) => Effect.Effect<A, E, R>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const installer = yield* makeProviderSyncInstaller(rootedFs(root));
      return yield* use(installer);
    }),
  );

describe("provider sync install orchestration", () => {
  it.effect("verifies an already-installed CLI and never runs its installer", () =>
    Effect.gen(function* () {
      const root = tempDir();
      try {
        const paths = pathsFor(root);
        writeExecutable(NodePath.join(paths.homeDir, ".local", "bin", "codex"));
        const entry = providerSyncEntryFor("codex");
        const { hooks, seen } = recordingHooks(() => Effect.succeed(true));
        const outcome = yield* withInstaller(root, (installer) =>
          installer.ensure({
            entry,
            detection: paths,
            resolved: resolveFor(entry, hooks),
          }),
        );
        expect(outcome).toEqual({ installed: true, installAttempted: false, installFailed: false });
        expect(seen).toEqual([]);
      } finally {
        cleanup(root);
      }
    }),
  );

  it.effect("installs a missing CLI once, and the next check sees the verified binary", () =>
    Effect.gen(function* () {
      const root = tempDir();
      try {
        const paths = pathsFor(root);
        const entry = providerSyncEntryFor("codex");
        let installs = 0;
        const { hooks } = recordingHooks(() =>
          Effect.sync(() => {
            installs += 1;
            writeExecutable(NodePath.join(paths.homeDir, ".local", "bin", "codex"));
            return true;
          }),
        );
        yield* withInstaller(root, (installer) =>
          Effect.gen(function* () {
            const first = yield* installer.ensure({
              entry,
              detection: paths,
              resolved: resolveFor(entry, hooks),
            });
            expect(first).toEqual({
              installed: false,
              installAttempted: true,
              installFailed: false,
            });
            yield* installer.settled;
            const second = yield* installer.ensure({
              entry,
              detection: paths,
              resolved: resolveFor(entry, hooks),
            });
            expect(second).toEqual({
              installed: true,
              installAttempted: false,
              installFailed: false,
            });
          }),
        );
        expect(installs).toBe(1);
      } finally {
        cleanup(root);
      }
    }),
  );

  it.effect("runs one install for providers sharing a CLI (OpenCode and OpenDesign)", () =>
    Effect.gen(function* () {
      const root = tempDir();
      try {
        const paths = pathsFor(root);
        const openCode = providerSyncEntryFor("opencode");
        const openDesign = providerSyncEntryFor("opendesign");
        const gate = yield* Deferred.make<void>();
        const started = yield* Deferred.make<void>();
        let installs = 0;
        const { hooks } = recordingHooks(() =>
          Effect.gen(function* () {
            installs += 1;
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(gate);
            writeExecutable(NodePath.join(paths.homeDir, ".local", "bin", "opencode"));
            return true;
          }),
        );
        yield* withInstaller(root, (installer) =>
          Effect.gen(function* () {
            const first = yield* installer.ensure({
              entry: openCode,
              detection: paths,
              resolved: resolveFor(openCode, hooks),
            });
            yield* Deferred.await(started);
            // OpenDesign resolves the same actual CLI, so its check joins the running
            // install instead of starting a second one.
            const second = yield* installer.ensure({
              entry: openDesign,
              detection: paths,
              resolved: resolveFor(openDesign, hooks),
            });
            expect(first.installAttempted).toBe(true);
            expect(second).toEqual({
              installed: false,
              installAttempted: true,
              installFailed: false,
            });
            yield* Deferred.succeed(gate, undefined);
            yield* installer.settled;
            const after = yield* installer.ensure({
              entry: openDesign,
              detection: paths,
              resolved: resolveFor(openDesign, hooks),
            });
            expect(after.installed).toBe(true);
          }),
        );
        expect(installs).toBe(1);
      } finally {
        cleanup(root);
      }
    }),
  );

  it.effect("counts a claimed-but-unverified install as a failure and retries next check", () =>
    Effect.gen(function* () {
      const root = tempDir();
      try {
        const paths = pathsFor(root);
        const entry = providerSyncEntryFor("codex");
        let installs = 0;
        const { hooks } = recordingHooks(() =>
          Effect.sync(() => {
            installs += 1;
            // The installer claims success but produces no binary.
            return true;
          }),
        );
        yield* withInstaller(root, (installer) =>
          Effect.gen(function* () {
            yield* installer.ensure({
              entry,
              detection: paths,
              resolved: resolveFor(entry, hooks),
            });
            yield* installer.settled;
            const next = yield* installer.ensure({
              entry,
              detection: paths,
              resolved: resolveFor(entry, hooks),
            });
            expect(next).toEqual({
              installed: false,
              installAttempted: true,
              installFailed: true,
            });
            yield* installer.settled;
          }),
        );
        // Each permitted check retries the still-missing CLI.
        expect(installs).toBe(2);
      } finally {
        cleanup(root);
      }
    }),
  );

  it.effect("counts a defecting installer as a failed attempt, not a crash", () =>
    Effect.gen(function* () {
      const root = tempDir();
      try {
        const paths = pathsFor(root);
        const entry = providerSyncEntryFor("codex");
        const { hooks } = recordingHooks(() => Effect.die(new Error("installer blew up")));
        yield* withInstaller(root, (installer) =>
          Effect.gen(function* () {
            yield* installer.ensure({
              entry,
              detection: paths,
              resolved: resolveFor(entry, hooks),
            });
            yield* installer.settled;
            const next = yield* installer.ensure({
              entry,
              detection: paths,
              resolved: resolveFor(entry, hooks),
            });
            expect(next.installFailed).toBe(true);
            expect(next.installAttempted).toBe(true);
            yield* installer.settled;
          }),
        );
      } finally {
        cleanup(root);
      }
    }),
  );

  it.effect("converges over permitted checks: attempt, verified failure, retry, installed", () =>
    Effect.gen(function* () {
      const root = tempDir();
      try {
        const paths = pathsFor(root);
        const entry = providerSyncEntryFor("codex");
        let installs = 0;
        const { hooks } = recordingHooks(() =>
          Effect.sync(() => {
            installs += 1;
            // Fail the first attempt (exit non-zero), succeed the second.
            if (installs === 1) return false;
            writeExecutable(NodePath.join(paths.homeDir, ".local", "bin", "codex"));
            return true;
          }),
        );
        yield* withInstaller(root, (installer) =>
          Effect.gen(function* () {
            const first = yield* installer.ensure({
              entry,
              detection: paths,
              resolved: resolveFor(entry, hooks),
            });
            yield* installer.settled;
            const second = yield* installer.ensure({
              entry,
              detection: paths,
              resolved: resolveFor(entry, hooks),
            });
            yield* installer.settled;
            const third = yield* installer.ensure({
              entry,
              detection: paths,
              resolved: resolveFor(entry, hooks),
            });
            expect(first).toEqual({
              installed: false,
              installAttempted: true,
              installFailed: false,
            });
            expect(second).toEqual({
              installed: false,
              installAttempted: true,
              installFailed: true,
            });
            expect(third).toEqual({
              installed: true,
              installAttempted: false,
              installFailed: false,
            });
          }),
        );
        expect(installs).toBe(2);
      } finally {
        cleanup(root);
      }
    }),
  );

  it.effect("a CLI that appears on its own clears a recorded failure", () =>
    Effect.gen(function* () {
      const root = tempDir();
      try {
        const paths = pathsFor(root);
        const entry = providerSyncEntryFor("codex");
        const { hooks } = recordingHooks(() => Effect.succeed(false));
        yield* withInstaller(root, (installer) =>
          Effect.gen(function* () {
            yield* installer.ensure({
              entry,
              detection: paths,
              resolved: resolveFor(entry, hooks),
            });
            yield* installer.settled;
            writeExecutable(NodePath.join(paths.homeDir, ".local", "bin", "codex"));
            const next = yield* installer.ensure({
              entry,
              detection: paths,
              resolved: resolveFor(entry, hooks),
            });
            expect(next).toEqual({
              installed: true,
              installAttempted: false,
              installFailed: false,
            });
          }),
        );
      } finally {
        cleanup(root);
      }
    }),
  );

  it.effect("never attempts providers without an automatic installer", () =>
    Effect.gen(function* () {
      const root = tempDir();
      try {
        const paths = pathsFor(root);
        // Kiro's map entry is manual: no automatic install, ever.
        const mistral = providerSyncEntryFor("kiro");
        const { hooks, seen, managedRuns } = recordingHooks(() => Effect.succeed(true));
        const outcome = yield* withInstaller(root, (installer) =>
          installer.ensure({
            entry: mistral,
            detection: paths,
            resolved: resolveFor(mistral, hooks),
          }),
        );
        expect(outcome).toEqual({
          installed: false,
          installAttempted: false,
          installFailed: false,
        });
        expect(seen).toEqual([]);

        // A "local" entry for a driver with no managed installer resolves to
        // none the same way — never attempted, never marked verified.
        const unsupported = {
          ...providerSyncEntryFor("fx"),
          installer: { kind: "local" as const },
        };
        const localOutcome = yield* withInstaller(root, (installer) =>
          installer.ensure({
            entry: unsupported,
            detection: paths,
            resolved: resolveFor(unsupported, hooks),
          }),
        );
        expect(localOutcome).toEqual({
          installed: false,
          installAttempted: false,
          installFailed: false,
        });
        expect(seen).toEqual([]);
        expect(managedRuns).toEqual([]);
      } finally {
        cleanup(root);
      }
    }),
  );

  it.effect(
    "installs MiniMax Code with npm only when mcode is missing, and never shares its sign-in",
    () =>
      Effect.gen(function* () {
        const entry = providerSyncEntryFor("minimaxCode");
        expect(entry.binaries).toEqual(["mcode"]);
        expect(entry.installer).toEqual({
          kind: "command",
          argv: ["npm", "install", "-g", "@minimax-ai/code"],
        });
        expect(entry.support).toBe("sign-in-here");
        expect(entry.credentialFiles).toEqual([]);
        expect(entry.keychain).toEqual([]);
        expect(entry.secretEnvironment).toBeUndefined();
        expect(entry.signInReason).toContain("Sign in on this machine");
        expect(
          resolveProviderInstall({
            entry,
            instance: undefined,
            hooks: {
              runCommand: () => Effect.succeed(true),
              runTessManaged: () => Effect.succeed(true),
              runAcpRegistry: () => Effect.succeed(true),
              runManagedPeerCli: () => Effect.succeed(true),
            },
          })?.installKey,
        ).toBe("cli:mcode");

        // Missing everywhere: the npm install runs (the mock installs nothing, so the
        // verified retry reports the failed attempt).
        const missingRoot = tempDir();
        try {
          const paths = pathsFor(missingRoot);
          const { hooks, seen } = recordingHooks(() => Effect.succeed(true));
          yield* withInstaller(missingRoot, (installer) =>
            Effect.gen(function* () {
              const outcome = yield* installer.ensure({
                entry,
                detection: paths,
                resolved: resolveFor(entry, hooks),
              });
              yield* installer.settled;
              expect(outcome).toEqual({
                installed: false,
                installAttempted: true,
                installFailed: false,
              });
              expect(seen).toEqual([["npm", "install", "-g", "@minimax-ai/code"]]);
              const retry = yield* installer.ensure({
                entry,
                detection: paths,
                resolved: resolveFor(entry, hooks),
              });
              expect(retry).toEqual({
                installed: false,
                installAttempted: true,
                installFailed: true,
              });
              yield* installer.settled;
              // The retry is a second attempt; it still installs nothing in this mock.
              expect(seen).toEqual([
                ["npm", "install", "-g", "@minimax-ai/code"],
                ["npm", "install", "-g", "@minimax-ai/code"],
              ]);
            }),
          );
        } finally {
          cleanup(missingRoot);
        }

        // An existing system mcode is preserved: detection finds it and no installer runs.
        const root = tempDir();
        try {
          const bin = NodePath.join(root, "bin");
          writeExecutable(NodePath.join(bin, "mcode"));
          const paths = pathsFor(root, { pathEnv: bin });
          const { hooks, seen } = recordingHooks(() =>
            Effect.die(new Error("must not install over an existing mcode")),
          );
          const outcome = yield* withInstaller(root, (installer) =>
            installer.ensure({ entry, detection: paths, resolved: resolveFor(entry, hooks) }),
          );
          expect(outcome).toEqual({
            installed: true,
            installAttempted: false,
            installFailed: false,
          });
          expect(seen).toEqual([]);
        } finally {
          cleanup(root);
        }

        // Discovery also sees an npm-global mcode that is not on PATH yet, with no
        // shell dotfile edit: the npm prefix bin is a detection candidate.
        const prefixRoot = tempDir();
        try {
          const prefixBin = NodePath.join(prefixRoot, "npm-prefix", "bin");
          writeExecutable(NodePath.join(prefixBin, "mcode"));
          const paths = pathsFor(prefixRoot, {
            env: { npm_config_prefix: NodePath.join(prefixRoot, "npm-prefix") },
          });
          expect(detectProviderBinary(entry, paths, rootedFs(prefixRoot)).found).toBe(
            NodePath.join(prefixBin, "mcode"),
          );
        } finally {
          cleanup(prefixRoot);
        }
      }),
  );

  it.effect("installs Qoder with npm and Vibe with uv, and a missing uv fails the install", () =>
    Effect.gen(function* () {
      const root = tempDir();
      try {
        const paths = pathsFor(root);
        const qoder = providerSyncEntryFor("qoder");
        const vibe = providerSyncEntryFor("mistral");
        // `false` is what the command hook answers when the program is not on PATH.
        const { hooks, seen } = recordingHooks((argv) => Effect.succeed(argv[0] !== "uv"));
        yield* withInstaller(root, (installer) =>
          Effect.gen(function* () {
            for (const entry of [qoder, vibe]) {
              yield* installer.ensure({
                entry,
                detection: paths,
                resolved: resolveFor(entry, hooks),
              });
            }
            yield* installer.settled;
            expect(seen).toEqual([
              ["npm", "install", "-g", "@qoder-ai/qodercli"],
              ["uv", "tool", "install", "--python", "3.14", "mistral-vibe"],
            ]);
            const retry = yield* installer.ensure({
              entry: vibe,
              detection: paths,
              resolved: resolveFor(vibe, hooks),
            });
            expect(retry).toEqual({
              installed: false,
              installAttempted: true,
              installFailed: true,
            });
            yield* installer.settled;
          }),
        );
      } finally {
        cleanup(root);
      }
    }),
  );

  it("requires Vibe's ACP executable even when its interactive CLI is already installed", () => {
    const root = tempDir();
    try {
      const bin = NodePath.join(root, "bin");
      const paths = pathsFor(root, { pathEnv: bin });
      const detect = () =>
        detectProviderBinary(providerSyncEntryFor("mistral"), paths, rootedFs(root)).found;
      writeExecutable(NodePath.join(bin, "vibe"));
      expect(detect()).toBeNull();
      writeExecutable(NodePath.join(bin, "vibe-acp"));
      expect(detect()).toBe(NodePath.join(bin, "vibe-acp"));
    } finally {
      cleanup(root);
    }
  });

  it("finds Tess's managed Qoder copy", () => {
    const root = tempDir();
    try {
      const paths = pathsFor(root);
      const managed = NodePath.join(
        paths.baseDir,
        "tools",
        "qoder",
        "1.4.0",
        "npm",
        "bin",
        "qodercli",
      );
      writeExecutable(managed);
      expect(
        detectProviderBinary(providerSyncEntryFor("qoder"), paths, rootedFs(root)).found,
      ).not.toBeNull();
    } finally {
      cleanup(root);
    }
  });

  it.effect("treats a provider with no CLI as installed", () =>
    Effect.gen(function* () {
      const root = tempDir();
      try {
        const paths = pathsFor(root);
        const cursor = providerSyncEntryFor("cursor");
        const { hooks } = recordingHooks(() => Effect.succeed(true));
        const outcome = yield* withInstaller(root, (installer) =>
          installer.ensure({
            entry: cursor,
            detection: paths,
            resolved: resolveFor(cursor, hooks),
          }),
        );
        expect(outcome.installed).toBe(true);
        expect(outcome.installAttempted).toBe(false);
      } finally {
        cleanup(root);
      }
    }),
  );

  it.effect("keeps a missing custom executable separate from a working default installation", () =>
    Effect.gen(function* () {
      const root = tempDir();
      try {
        const paths = pathsFor(root);
        const entry = providerSyncEntryFor("codex");
        const { hooks, seen } = recordingHooks(() => Effect.succeed(true));
        const standard = NodePath.join(root, "bin");
        writeExecutable(NodePath.join(standard, "codex"));
        yield* withInstaller(root, (installer) =>
          Effect.gen(function* () {
            for (const binaryPath of [
              NodePath.join(root, "tools", "custom-codex"),
              "custom-codex",
            ]) {
              const input = { entry, resolved: resolveFor(entry, hooks) };
              const custom = yield* installer.ensure({
                ...input,
                detection: { ...paths, pathEnv: standard, binaryPath },
              });
              expect(custom).toEqual({
                installed: false,
                installAttempted: false,
                installFailed: false,
              });
              const ordinary = yield* installer.ensure({
                ...input,
                detection: { ...paths, pathEnv: standard },
              });
              expect(ordinary.installed).toBe(true);
            }
          }),
        );
        expect(seen).toEqual([]);
      } finally {
        cleanup(root);
      }
    }),
  );

  it.effect("checks the configured binaryPath like any other candidate", () =>
    Effect.gen(function* () {
      const root = tempDir();
      try {
        const custom = NodePath.join(root, "elsewhere", "my-codex");
        writeExecutable(custom);
        const paths = { ...pathsFor(root), binaryPath: custom };
        const entry = providerSyncEntryFor("codex");
        const { hooks, seen } = recordingHooks(() => Effect.succeed(true));
        const outcome = yield* withInstaller(root, (installer) =>
          installer.ensure({
            entry,
            detection: paths,
            resolved: resolveFor(entry, hooks),
          }),
        );
        expect(outcome.installed).toBe(true);
        expect(seen).toEqual([]);
      } finally {
        cleanup(root);
      }
    }),
  );
});

describe("provider install resolution", () => {
  it.effect("sends a managed Codex setup to the managed installer, not the npm command", () =>
    Effect.gen(function* () {
      const managed: Array<string> = [];
      const hooks: ProviderInstallHooks = {
        runCommand: () => Effect.die(new Error("managed codex must not run npm")),
        runTessManaged: (driver) => {
          managed.push(driver);
          return Effect.succeed(true);
        },
        runAcpRegistry: () => Effect.die(new Error("unexpected registry install")),
        runManagedPeerCli: () => Effect.die(new Error("unexpected peer CLI install")),
      };
      const entry = providerSyncEntryFor("codex");
      const resolved = resolveFor(entry, hooks, {
        driver: ProviderDriverKind.make("codex"),
        config: { setupMode: "managed" },
      });
      expect(resolved?.installKey).toBe("cli:codex");
      expect(yield* resolved!.install).toBe(true);
      expect(managed).toEqual(["codex"]);
    }),
  );

  it("gives providers sharing a CLI one dedup key, and distinct CLIs distinct keys", () => {
    const { hooks } = recordingHooks(() => Effect.succeed(true));
    const openCode = resolveFor(providerSyncEntryFor("opencode"), hooks);
    const openDesign = resolveFor(providerSyncEntryFor("opendesign"), hooks);
    const codex = resolveFor(providerSyncEntryFor("codex"), hooks);
    expect(openCode?.installKey).toBe("cli:opencode");
    expect(openDesign?.installKey).toBe("cli:opencode");
    expect(codex?.installKey).toBe("cli:codex");
  });

  it.effect("keys a bare registry install by agent and refuses it without an instance", () =>
    Effect.gen(function* () {
      const agentRuns: Array<string> = [];
      const hooks: ProviderInstallHooks = {
        runCommand: () => Effect.die(new Error("registry installs do not use argv")),
        runTessManaged: () => Effect.die(new Error("unexpected managed install")),
        runAcpRegistry: (instance) => {
          agentRuns.push(String((instance.config as Record<string, unknown>).agentId));
          return Effect.succeed(true);
        },
        runManagedPeerCli: () => Effect.die(new Error("unexpected peer CLI install")),
      };
      const registry = providerSyncEntryFor("acpRegistry");
      expect(resolveFor(registry, hooks)).toBeNull();
      const instance: ProviderInstanceConfig = {
        driver: ProviderDriverKind.make("acpRegistry"),
        config: { agentId: "glm-acp-agent", source: "registry" },
      };
      const resolved = resolveFor(registry, hooks, instance, "glm-acp-agent");
      // A bare registry entry names no binaries, so the agent identity dedups it.
      expect(resolved?.installKey).toBe("acpRegistry:glm-acp-agent");
      expect(yield* resolved!.install).toBe(true);
      expect(agentRuns).toEqual(["glm-acp-agent"]);
    }),
  );

  it.effect("routes local Muse/Devin entries to the managed peer CLI hook only when run", () =>
    Effect.gen(function* () {
      const managedRuns: Array<string> = [];
      const { hooks, seen } = recordingHooks(
        () => Effect.die(new Error("peer CLI installs do not use argv")),
        (driver) => {
          managedRuns.push(driver);
          return Effect.succeed(true);
        },
      );
      // Muse and Devin carry { kind: "local" } in the map; hooks stay
      // suspended until the resolved install actually runs.
      const muse = resolveFor(providerSyncEntryFor("muse"), hooks);
      const devin = resolveFor(providerSyncEntryFor("devin"), hooks);
      expect(muse?.installKey).toBe("cli:muse");
      expect(devin?.installKey).toBe("cli:devin,devin-pool");
      expect(managedRuns).toEqual([]);
      expect(yield* muse!.install).toBe(true);
      expect(yield* devin!.install).toBe(true);
      expect(managedRuns).toEqual(["muse", "devin"]);
      expect(seen).toEqual([]);

      // A "local" entry for any other driver resolves to no installer.
      const unsupported = {
        ...providerSyncEntryFor("fx"),
        installer: { kind: "local" as const },
      };
      expect(resolveFor(unsupported, hooks)).toBeNull();
    }),
  );
});

describe("post-install refresh callback", () => {
  it.effect("runs the callback once, only after the install verifies", () =>
    Effect.gen(function* () {
      const root = tempDir();
      try {
        const paths = pathsFor(root);
        const entry = providerSyncEntryFor("codex");
        let installs = 0;
        let refreshes = 0;
        const { hooks } = recordingHooks(() =>
          Effect.sync(() => {
            installs += 1;
            writeExecutable(NodePath.join(paths.homeDir, ".local", "bin", "codex"));
            return true;
          }),
        );
        const onVerifiedInstall = Effect.sync(() => {
          refreshes += 1;
        });
        yield* withInstaller(root, (installer) =>
          Effect.gen(function* () {
            const ensure = () =>
              installer.ensure({
                entry,
                detection: paths,
                resolved: resolveFor(entry, hooks),
                onVerifiedInstall,
              });
            yield* ensure();
            // The callback stays off the check's path.
            expect(refreshes).toBe(0);
            yield* installer.settled;
            expect(refreshes).toBe(1);
            // The now-installed provider triggers no refresh.
            yield* ensure();
            yield* installer.settled;
            expect(refreshes).toBe(1);
          }),
        );
        expect(installs).toBe(1);
      } finally {
        cleanup(root);
      }
    }),
  );

  it.effect("skips the callback when the install stays unverified", () =>
    Effect.gen(function* () {
      const root = tempDir();
      try {
        const paths = pathsFor(root);
        const entry = providerSyncEntryFor("codex");
        let refreshes = 0;
        const { hooks } = recordingHooks(() => Effect.succeed(true));
        yield* withInstaller(root, (installer) =>
          Effect.gen(function* () {
            yield* installer.ensure({
              entry,
              detection: paths,
              resolved: resolveFor(entry, hooks),
              onVerifiedInstall: Effect.sync(() => {
                refreshes += 1;
              }),
            });
            yield* installer.settled;
          }),
        );
        expect(refreshes).toBe(0);
      } finally {
        cleanup(root);
      }
    }),
  );

  it.effect("fires once for providers sharing one CLI attempt", () =>
    Effect.gen(function* () {
      const root = tempDir();
      try {
        const paths = pathsFor(root);
        const openCode = providerSyncEntryFor("opencode");
        const openDesign = providerSyncEntryFor("opendesign");
        const gate = yield* Deferred.make<void>();
        const started = yield* Deferred.make<void>();
        let refreshes = 0;
        const { hooks } = recordingHooks(() =>
          Effect.gen(function* () {
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(gate);
            writeExecutable(NodePath.join(paths.homeDir, ".local", "bin", "opencode"));
            return true;
          }),
        );
        yield* withInstaller(root, (installer) =>
          Effect.gen(function* () {
            yield* installer.ensure({
              entry: openCode,
              detection: paths,
              resolved: resolveFor(openCode, hooks),
              onVerifiedInstall: Effect.sync(() => {
                refreshes += 1;
              }),
            });
            yield* Deferred.await(started);
            // The second provider joins the same attempt, so its callback is the same call.
            yield* installer.ensure({
              entry: openDesign,
              detection: paths,
              resolved: resolveFor(openDesign, hooks),
              onVerifiedInstall: Effect.sync(() => {
                refreshes += 1;
              }),
            });
            yield* Deferred.succeed(gate, undefined);
            yield* installer.settled;
            expect(refreshes).toBe(1);
          }),
        );
      } finally {
        cleanup(root);
      }
    }),
  );

  it.effect("a defecting callback cannot flip the verified outcome", () =>
    Effect.gen(function* () {
      const root = tempDir();
      try {
        const paths = pathsFor(root);
        const entry = providerSyncEntryFor("codex");
        const { hooks } = recordingHooks(() =>
          Effect.sync(() => {
            writeExecutable(NodePath.join(paths.homeDir, ".local", "bin", "codex"));
            return true;
          }),
        );
        yield* withInstaller(root, (installer) =>
          Effect.gen(function* () {
            yield* installer.ensure({
              entry,
              detection: paths,
              resolved: resolveFor(entry, hooks),
              onVerifiedInstall: Effect.die(new Error("registry defect")),
            });
            yield* installer.settled;
            const next = yield* installer.ensure({
              entry,
              detection: paths,
              resolved: resolveFor(entry, hooks),
            });
            expect(next).toEqual({
              installed: true,
              installAttempted: false,
              installFailed: false,
            });
          }),
        );
      } finally {
        cleanup(root);
      }
    }),
  );
});
