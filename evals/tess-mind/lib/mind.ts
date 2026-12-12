// oxlint-disable effecttsgo/node-builtin-import -- synchronous local eval code runs outside Effect.
// The production mind, opened on an isolated state dir: evals ingest and plan through the same
// TessMindService the server runs, so every write-time signal, trait and embedding is real.
import * as NodeFS from "node:fs";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";

import * as ServerConfig from "../../../apps/server/src/config.ts";
import * as ServerSecretStore from "../../../apps/server/src/auth/ServerSecretStore.ts";
import * as TessKernel from "../../../apps/server/src/tess/TessKernelService.ts";
import * as TessMindService from "../../../apps/server/src/tess/mind/TessMindService.ts";

process.env.T3_TESS_EMBEDDER_DIR ??= "/Volumes/DellSSD/tess-models/bge-small-en-v1.5";

type Mind = TessMindService.TessMindService["Service"];

export type PlanResult = Effect.Success<ReturnType<Mind["contextPlan"]>>;
type MindStores = Parameters<Parameters<Mind["run"]>[0]>[0];

export interface OpenMind {
  readonly ingest: (input: Parameters<Mind["ingestTurn"]>[0]) => Promise<void>;
  readonly plan: (input: Parameters<Mind["contextPlan"]>[0]) => Promise<PlanResult>;
  readonly run: <A>(op: (mind: MindStores) => A) => Promise<A>;
  readonly close: () => Promise<void>;
}

/** A fresh mind in `baseDir` (created, and deleted on close). */
export async function openMind(baseDir: string): Promise<OpenMind> {
  NodeFS.rmSync(baseDir, { recursive: true, force: true });
  NodeFS.mkdirSync(baseDir, { recursive: true });
  const layer = TessMindService.layer.pipe(
    Layer.provideMerge(TessKernel.layer),
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provideMerge(ServerConfig.layerTest(".", baseDir)),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const runtime = ManagedRuntime.make(layer);
  const mind = await runtime.runPromise(Effect.service(TessMindService.TessMindService));
  return {
    ingest: (input) => runtime.runPromise(mind.ingestTurn(input)),
    plan: (input) => runtime.runPromise(mind.contextPlan(input)),
    run: (op) => runtime.runPromise(mind.run(op)),
    close: async () => {
      await runtime.dispose();
      NodeFS.rmSync(baseDir, { recursive: true, force: true });
    },
  };
}
