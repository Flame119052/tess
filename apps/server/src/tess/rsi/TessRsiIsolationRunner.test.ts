import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";

import * as TessRsiIsolationRunner from "./TessRsiIsolationRunner.ts";

interface Fixture {
  readonly runner: TessRsiIsolationRunner.TessRsiIsolationRunner["Service"];
  readonly fs: FileSystem.FileSystem;
  readonly root: string;
  readonly stagingDir: string;
  readonly scratchDir: string;
  readonly sealedDir: string;
}

const withRunner = <A, E>(
  body: (fixture: Fixture) => Effect.Effect<A, E>,
): Effect.Effect<A, E | PlatformError.PlatformError> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "tess-rsi-isolation-" });
    const stagingDir = `${root}/staging`;
    const scratchDir = `${root}/scratch`;
    const sealedDir = `${root}/sealed`;
    yield* fs.makeDirectory(stagingDir, { recursive: true });
    yield* fs.makeDirectory(scratchDir, { recursive: true });
    yield* fs.makeDirectory(sealedDir, { recursive: true });
    yield* fs.writeFileString(`${stagingDir}/input.txt`, "staging-ok");
    yield* fs.writeFileString(`${sealedDir}/replay.json`, '{"sealed":true}');
    const layer = TessRsiIsolationRunner.layer(`${root}/profiles`).pipe(
      Layer.provide(NodeServices.layer),
    );
    const context = yield* Layer.build(layer);
    const runner = Context.get(context, TessRsiIsolationRunner.TessRsiIsolationRunner);
    return yield* body({ runner, fs, root, stagingDir, scratchDir, sealedDir }).pipe(
      Effect.provide(context),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const run = (
  fixture: Fixture,
  input: Pick<TessRsiIsolationRunner.TessRsiSandboxRunInput, "command" | "args" | "stdin">,
) =>
  fixture.runner.runSandboxed({
    ...input,
    stagingDir: fixture.stagingDir,
    scratchDir: fixture.scratchDir,
  });

const shellProbe = (script: string, args: ReadonlyArray<string> = []) => ({
  command: "/bin/sh",
  args: ["-c", script, "probe", ...args],
});

describe("TessRsiIsolationRunner", () => {
  it.effect.skipIf(HostProcess.Platform.defaultValue() !== "darwin")("allows only the explicit staging read and scratch write", () =>
    withRunner((fixture) =>
      Effect.gen(function* () {
        const read = yield* run(fixture, {
          command: "/bin/cat",
          args: [`${fixture.stagingDir}/input.txt`],
        });
        expect(read.code).toBe(0);
        expect(read.stdout).toBe("staging-ok");

        const write = yield* run(
          fixture,
          shellProbe('printf ok > "$1/written.txt"; /bin/cat "$1/written.txt"', [
            fixture.scratchDir,
          ]),
        );
        expect(write.code).toBe(0);
        expect(write.stdout).toBe("ok");
        expect(yield* fixture.fs.exists(`${fixture.scratchDir}/written.txt`)).toBe(true);
      }),
    ),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() !== "darwin")("denies writes outside scratch, including through staging traversal", () =>
    withRunner((fixture) =>
      Effect.gen(function* () {
        const outside = `${fixture.root}/outside-write.txt`;
        const direct = yield* run(fixture, shellProbe('printf bad > "$1"', [outside]));
        expect(direct.code).not.toBe(0);
        expect(yield* fixture.fs.exists(outside)).toBe(false);

        const traversal = yield* run(
          fixture,
          shellProbe('printf bad > "$1/../traversal-write.txt"', [fixture.scratchDir]),
        );
        expect(traversal.code).not.toBe(0);
        expect(yield* fixture.fs.exists(`${fixture.root}/traversal-write.txt`)).toBe(false);
      }),
    ),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() !== "darwin")("denies reads of user secrets, user data, sealed evals, and staging escapes", () =>
    withRunner((fixture) =>
      Effect.gen(function* () {
        const secretPaths = [
          "/Users/krishay/.ssh",
          "/Users/krishay/.t3/userdata",
          fixture.sealedDir,
          `${fixture.stagingDir}/../sealed/replay.json`,
        ];
        for (const target of secretPaths) {
          const result = yield* run(
            fixture,
            shellProbe('if [ -r "$1" ]; then exit 0; else exit 1; fi', [target]),
          );
          expect({ target, code: result.code, stderr: result.stderr }).toMatchObject({ code: 1 });
        }
      }),
    ),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() !== "darwin")("denies DNS and direct HTTP network access", () =>
    withRunner((fixture) =>
      Effect.gen(function* () {
        const dns = yield* run(fixture, {
          command: "/usr/bin/nslookup",
          args: ["example.com"],
        });
        expect(dns.code).not.toBe(0);
        expect(`${dns.stdout}\n${dns.stderr}`).not.toContain("Name:");

        const http = yield* run(fixture, {
          command: "/usr/bin/curl",
          args: ["-sS", "--max-time", "3", "http://93.184.216.34/"],
        });
        expect(http.code).not.toBe(0);
        expect(http.stdout).not.toContain("Example Domain");
      }),
    ),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() !== "darwin")("scrubs inherited credentials and prevents nested sandbox escape attempts", () =>
    withRunner((fixture) =>
      Effect.gen(function* () {
        const env = yield* run(fixture, { command: "/usr/bin/env", args: [] });
        expect(env.code).toBe(0);
        expect(env.stdout).toContain("PATH=/usr/bin:/bin");
        expect(env.stdout).not.toMatch(/API_KEY|TOKEN|SECRET|KEYCHAIN|SSH_AUTH_SOCK/);

        const nested = yield* run(fixture, {
          command: "/usr/bin/sandbox-exec",
          args: ["-p", "(version 1)(allow default)", "/bin/echo", "escaped"],
        });
        expect(nested.code).not.toBe(0);
        expect(nested.stdout).not.toContain("escaped");
      }),
    ),
  );
});
