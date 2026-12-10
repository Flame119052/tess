import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as TessRsiIsolationRunner from "./TessRsiIsolationRunner.ts";
import * as TessRsiSealedEvalStore from "./TessRsiSealedEvalStore.ts";

const withStores = <A, E>(
  body: (fixture: {
    readonly store: TessRsiSealedEvalStore.TessRsiSealedEvalStore["Service"];
    readonly runner: TessRsiIsolationRunner.TessRsiIsolationRunner["Service"];
    readonly fs: FileSystem.FileSystem;
    readonly root: string;
    readonly sealedDir: string;
  }) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "tess-rsi-sealed-" });
    const sealedDir = `${root}/sealed`;
    const layer = Layer.mergeAll(
      TessRsiSealedEvalStore.layer(sealedDir),
      TessRsiIsolationRunner.layer(`${root}/profiles`),
    ).pipe(Layer.provide(NodeServices.layer));
    const context = yield* Layer.build(layer);
    return yield* body({
      store: Context.get(context, TessRsiSealedEvalStore.TessRsiSealedEvalStore),
      runner: Context.get(context, TessRsiIsolationRunner.TessRsiIsolationRunner),
      fs,
      root,
      sealedDir,
    }).pipe(Effect.provide(context));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

describe("TessRsiSealedEvalStore", () => {
  it.effect("installs owner-only sealed eval files and the gate can load them", () =>
    withStores(({ store, fs, sealedDir }) =>
      Effect.gen(function* () {
        const gate = yield* store.loadForGate();
        expect(gate.cases).toHaveLength(52);
        expect(gate.replaySetHash).toMatch(/^[a-f0-9]{64}$/);
        expect(gate.scorerHash).toMatch(/^[a-f0-9]{64}$/);
        expect((yield* fs.stat(sealedDir)).mode & 0o777).toBe(0o700);
        expect((yield* fs.stat(`${sealedDir}/replay-v1.json`)).mode & 0o777).toBe(0o600);
        expect((yield* fs.stat(`${sealedDir}/scorer-v1.json`)).mode & 0o777).toBe(0o600);
        expect((yield* fs.stat(`${sealedDir}/meta-eval-v1.json`)).mode & 0o777).toBe(0o600);
      }),
    ),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() !== "darwin")(
    "a sandboxed improver process cannot read the sealed eval directory",
    () =>
      withStores(({ store, runner, root, sealedDir }) =>
      Effect.gen(function* () {
        yield* store.ensureSealed();
        const stagingDir = `${root}/staging`;
        const scratchDir = `${root}/scratch`;
        const result = yield* runner.runSandboxed({
          command: "/bin/sh",
          args: [
            "-c",
            'if [ -r "$1" ] || [ -r "$2" ]; then exit 0; else exit 1; fi',
            "probe",
            sealedDir,
            `${sealedDir}/replay-v1.json`,
          ],
          stagingDir,
          scratchDir,
        });
        expect(result.code).toBe(1);
      }),
    ),
  );

  it.effect("fails closed when sealed replay contents were rewritten", () =>
    withStores(({ store, fs, sealedDir }) =>
      Effect.gen(function* () {
        yield* store.ensureSealed();
        yield* fs.writeFileString(`${sealedDir}/replay-v1.json`, '{"not":"a replay"}\n');
        const exit = yield* store.loadForGate().pipe(Effect.exit);
        expect(exit._tag).toBe("Failure");
      }),
    ),
  );
});
