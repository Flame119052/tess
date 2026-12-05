import * as Effect from "effect/Effect";

import { initialTessEntityStoredState, TessEntityStore } from "./entity/TessEntityStore.ts";

/** Reads the replicated ownership file without joining the ownership service graph. */
export const readLocalTessEntityState = (stateDir: string) =>
  Effect.sync(() => {
    const store = new TessEntityStore(`${stateDir}/tess/entity/entity-store.json`, {
      flushDirectory: false,
    });
    return store.read(
      initialTessEntityStoredState({
        localHostId: "unknown-local-host",
        nowIso: "1970-01-01T00:00:00.000Z",
      }),
    );
  });
