import type { ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";

/** How many helpers run on this machine, for its helper limit. */
export class RunningHelpers extends Context.Service<
  RunningHelpers,
  {
    /** An unreadable count is 0, so a database hiccup never holds work. */
    readonly count: (excludeThreadId?: ThreadId) => Effect.Effect<number>;
  }
>()("t3/loadGuard/RunningHelpers") {}

export const layer = Layer.effect(
  RunningHelpers,
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    return RunningHelpers.of({
      count: Effect.fn("RunningHelpers.count")((excludeThreadId?: ThreadId) =>
        projections.countRunningHelpers(excludeThreadId).pipe(Effect.orElseSucceed(() => 0)),
      ),
    });
  }),
);
