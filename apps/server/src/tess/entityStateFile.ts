// oxlint-disable effecttsgo/node-builtin-import -- a stat decides whether the small ownership document needs reading again.
import * as NodeFS from "node:fs";

import { TessEntityHost } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export interface LocalTessEntityHosts {
  readonly localHostId: string;
  readonly hosts: ReadonlyArray<TessEntityHost>;
}

// Model and speech calls run on every Tess turn and must not join the ownership service
// graph, so the running service hands them its in-memory view through this registry.
const running = new Map<string, () => LocalTessEntityHosts>();

export const registerRunningTessEntityState = (
  stateDir: string,
  read: () => LocalTessEntityHosts,
) =>
  Effect.acquireRelease(
    Effect.sync(() => running.set(stateDir, read)),
    () => Effect.sync(() => running.delete(stateDir)),
  );

const decodeHosts = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({ localHostId: Schema.String, hosts: Schema.Array(TessEntityHost) }),
  ),
);
const fileCache = new Map<
  string,
  { readonly size: number; readonly mtimeMs: number; readonly value: LocalTessEntityHosts }
>();

const readFromFile = (path: string): LocalTessEntityHosts => {
  const stats = NodeFS.statSync(path);
  const cached = fileCache.get(path);
  if (cached !== undefined && cached.size === stats.size && cached.mtimeMs === stats.mtimeMs) {
    return cached.value;
  }
  const value = decodeHosts(NodeFS.readFileSync(path, "utf8"));
  fileCache.set(path, { size: stats.size, mtimeMs: stats.mtimeMs, value });
  return value;
};

export class LocalTessEntityStateError extends Schema.TaggedError<LocalTessEntityStateError>()(
  "LocalTessEntityStateError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not read which machines Tess knows.";
  }
}

/** Which machines Tess knows, for placing model and speech work; never parses on the hot path. */
export const readLocalTessEntityState = (stateDir: string) =>
  Effect.try({
    try: () =>
      running.get(stateDir)?.() ?? readFromFile(`${stateDir}/tess/entity/entity-store.json`),
    catch: (cause) => new LocalTessEntityStateError({ cause }),
  });
