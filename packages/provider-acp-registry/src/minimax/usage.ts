import type { ServerProviderUsageLimits } from "@t3tools/contracts";
import type { ProviderAgentUsageLimitsReader } from "@t3tools/provider-core/server/agentUsageLimits";

import { makeUnavailableUsageLimits } from "@t3tools/provider-core/server/usageLimits";
import { spawnAndCollect } from "@t3tools/provider-core/server/snapshotProbe";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { miniMaxUsageLimits } from "./account.ts";
import type { MiniMaxCodeSettings } from "./settings.ts";

/** Runs `mcode provider list --json` once and returns its stdout, or "" on any failure. */
export function readMiniMaxProviderList(input: {
  readonly command: string;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
}): Effect.Effect<string> {
  return spawnAndCollect(
    input.command,
    ChildProcess.make(input.command, ["provider", "list", "--json"], {
      cwd: input.cwd,
      env: input.env,
      extendEnv: false,
      forceKillAfter: "2 seconds",
    }),
    { maxStdoutBytes: 256 * 1024 },
  ).pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, input.spawner),
    Effect.timeout("10 seconds"),
    Effect.orElseSucceed(() => ({ stdout: "", stderr: "", code: 1 })),
    Effect.map((result) => (result.code === 0 ? result.stdout : "")),
  );
}

/**
 * Token Plan quota reader for MiniMax Code. API billing has no Token Plan
 * quota to read, and a probe without a quota reading reports unavailable
 * instead of bars.
 */
export function makeMiniMaxCodeUsageLimitsReader(input: {
  readonly billing: MiniMaxCodeSettings["billing"];
  readonly readProviderList: Effect.Effect<string>;
}): ProviderAgentUsageLimitsReader {
  const checkedAt = Effect.map(Clock.currentTimeMillis, (now) =>
    DateTime.formatIso(DateTime.makeUnsafe(now)),
  );
  const read: Effect.Effect<ServerProviderUsageLimits> = Effect.gen(function* () {
    const at = yield* checkedAt;
    if (input.billing === "api") {
      return makeUnavailableUsageLimits({
        checkedAt: at,
        reason: "unsupported",
        message: "API billing has no MiniMax Token Plan quota.",
      });
    }
    const output = yield* input.readProviderList.pipe(Effect.orElseSucceed(() => ""));
    return (
      miniMaxUsageLimits(output, at) ??
      makeUnavailableUsageLimits({
        checkedAt: at,
        reason: "probeFailed",
        message: "MiniMax Code did not report Token Plan quota.",
      })
    );
  });
  return { read, invalidate: Effect.void };
}
