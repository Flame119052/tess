// oxlint-disable effecttsgo/node-builtin-import -- sandbox profile names use a synchronous, deterministic local digest.
import * as NodeCrypto from "node:crypto";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as HostProcess from "@t3tools/shared/HostProcess";

import * as ProcessRunner from "../../processRunner.ts";

export interface TessRsiSandboxRunInput {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly stdin?: string | undefined;
  readonly stagingDir: string;
  readonly scratchDir: string;
  readonly timeout?: Duration.Input | undefined;
  readonly maxOutputBytes?: number | undefined;
}

export interface TessRsiSandboxRunOutput {
  readonly stdout: string;
  readonly stderr: string;
  readonly code: number | null;
  readonly timedOut: boolean;
  readonly profilePath: string;
  readonly stagingDir: string;
  readonly scratchDir: string;
}

export class TessRsiIsolationError extends Schema.TaggedError<TessRsiIsolationError>()(
  "TessRsiIsolationError",
  {
    code: Schema.Literals(["unsupported_platform", "filesystem_failed", "process_failed"]),
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Tess RSI isolation failed (${this.code}): ${this.detail}`;
  }
}

export class TessRsiIsolationRunner extends Context.Service<
  TessRsiIsolationRunner,
  {
    readonly runSandboxed: (
      input: TessRsiSandboxRunInput,
    ) => Effect.Effect<TessRsiSandboxRunOutput, TessRsiIsolationError>;
    readonly renderProfile: (input: {
      readonly stagingDir: string;
      readonly scratchDir: string;
    }) => string;
  }
>()("t3/tess/rsi/TessRsiIsolationRunner") {}

const quoteSbplString = (value: string) => `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

const sbplPathList = (paths: ReadonlyArray<string>, operation: string) =>
  paths.map((path) => `    (${operation} ${quoteSbplString(path)})`).join("\n");

const renderProfile = (input: { readonly stagingDir: string; readonly scratchDir: string }) => {
  const readPaths = [input.stagingDir];
  const writePaths = [input.scratchDir];
  return `(version 1)
(deny default)
(import "system.sb")

;; RSI v1: no network of any kind, including direct sockets and the XPC services
;; through which macOS DNS resolution can otherwise bypass socket filtering.
(deny network*)
(deny network-outbound
  (literal "/private/var/run/mDNSResponder"))
(deny mach-lookup
  (global-name "com.apple.dnssd.service"
               "com.apple.mDNSResponder"
               "com.apple.system.DirectoryService.libinfo_v1"
               "com.apple.system.opendirectoryd.libinfo"
               "com.apple.system.opendirectoryd.membership"))

;; A nested sandbox-exec must never be able to replace this profile with a weaker one.
(deny process-exec
  (literal "/usr/bin/sandbox-exec"))
(allow process-fork process-exec)

;; Platform binaries and the small amount of system configuration they need to start.
(allow file-read* file-test-existence file-map-executable
  (subpath "/bin")
  (subpath "/usr/bin")
  (subpath "/sbin")
  (subpath "/usr/sbin")
  (subpath "/private/var/select")
  (subpath "/private/etc/ssl"))

;; User data is deliberately absent. Only the explicit staging area is readable.
(allow file-read* file-test-existence
${sbplPathList(readPaths, "subpath")})
(allow file-read-metadata file-test-existence
${sbplPathList(readPaths, "path-ancestors")})

;; Only the scratch directory is writable.
(allow file-read* file-write* file-test-existence
${sbplPathList(writePaths, "subpath")})
(allow file-read-metadata file-test-existence
${sbplPathList(writePaths, "path-ancestors")})
`;
};

const make = Effect.fn("TessRsiIsolationRunner.make")(function* (profileDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const processRunner = yield* ProcessRunner.ProcessRunner;

  const filesystemError = (detail: string) => (cause: unknown) =>
    new TessRsiIsolationError({
      code: "filesystem_failed",
      detail,
      cause,
    });

  const runSandboxed: TessRsiIsolationRunner["Service"]["runSandboxed"] = Effect.fn(
    "TessRsiIsolationRunner.runSandboxed",
  )(function* (input) {
    const platform = yield* HostProcess.Platform;
    if (platform !== "darwin") {
      return yield* new TessRsiIsolationError({
        code: "unsupported_platform",
        detail: `sandbox-exec isolation is only implemented on macOS; got ${platform}`,
      });
    }

    yield* fs
      .makeDirectory(input.stagingDir, { recursive: true })
      .pipe(Effect.mapError(filesystemError("Could not create the sandbox staging directory.")));
    yield* fs
      .makeDirectory(input.scratchDir, { recursive: true })
      .pipe(Effect.mapError(filesystemError("Could not create the sandbox scratch directory.")));
    yield* fs
      .makeDirectory(profileDir, { recursive: true })
      .pipe(Effect.mapError(filesystemError("Could not create the sandbox profile directory.")));

    const [stagingDir, scratchDir] = yield* Effect.all([
      fs.realPath(input.stagingDir),
      fs.realPath(input.scratchDir),
    ]).pipe(
      Effect.mapError(filesystemError("Could not resolve sandbox staging and scratch paths.")),
    );

    const profile = renderProfile({ stagingDir, scratchDir });
    const profileHash = NodeCrypto.createHash("sha256").update(profile).digest("hex").slice(0, 24);
    const profilePath = path.join(profileDir, `rsi-sandbox-${profileHash}.sb`);
    yield* fs
      .writeFileString(profilePath, profile)
      .pipe(Effect.mapError(filesystemError("Could not write the sandbox profile.")));
    yield* fs
      .chmod(profilePath, 0o600)
      .pipe(
        Effect.mapError(filesystemError("Could not restrict the sandbox profile permissions.")),
      );

    const envPrefix = [
      "/usr/bin/env",
      "-i",
      `HOME=${scratchDir}`,
      `TMPDIR=${scratchDir}`,
      "PATH=/usr/bin:/bin",
      "LANG=C",
      "TERM=dumb",
      input.command,
      ...input.args,
    ];
    const result = yield* processRunner
      .run({
        command: "/usr/bin/sandbox-exec",
        args: ["-f", profilePath, ...envPrefix],
        ...(input.stdin !== undefined ? { stdin: input.stdin } : {}),
        cwd: scratchDir,
        timeout: input.timeout ?? "10 seconds",
        timeoutBehavior: "timedOutResult",
        outputMode: "truncate",
        maxOutputBytes: input.maxOutputBytes ?? 64 * 1024,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new TessRsiIsolationError({
              code: "process_failed",
              detail: "Could not execute the sandboxed command.",
              cause,
            }),
        ),
      );

    return {
      stdout: result.stdout,
      stderr: result.stderr,
      code: result.code,
      timedOut: result.timedOut,
      profilePath,
      stagingDir,
      scratchDir,
    } satisfies TessRsiSandboxRunOutput;
  });

  return TessRsiIsolationRunner.of({
    runSandboxed,
    renderProfile,
  });
});

export const layer = (profileDir: string) =>
  Layer.effect(TessRsiIsolationRunner, make(profileDir)).pipe(Layer.provide(ProcessRunner.layer));
