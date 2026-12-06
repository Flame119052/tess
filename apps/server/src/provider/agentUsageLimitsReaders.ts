import {
  makeMistralUsageLimitsReader,
  readMistralAccount,
  readVibePlanText,
} from "@t3tools/provider-mistral/server";
import { makeZCodeUsageLimitsReader } from "@t3tools/provider-zcode/server";
import { makeDevinUsageLimitsReader } from "@t3tools/provider-devin/server";
import {
  ProviderAgentUsageLimitsReaders,
  type ProviderAgentUsageLimitsReader,
} from "@t3tools/provider-core/server/agentUsageLimits";
import { makeUnavailableUsageLimits } from "@t3tools/provider-core/server/usageLimits";
import { ProviderDriverKind, type ServerProviderUsageLimits } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { makeCopilotUsageLimitsReader } from "./copilotUsageLimits.ts";
import { makeGlmUsageLimitsReader } from "./glmUsageLimits.ts";

/**
 * Hosted agents whose quota T3 can read itself. The ACP registry hosts many
 * agents, but only a few publish a first-party quota source.
 */
const readDevin = (
  environment: NodeJS.ProcessEnv,
): Effect.Effect<ProviderAgentUsageLimitsReader, never, FileSystem.FileSystem | Path.Path> =>
  makeDevinUsageLimitsReader(environment).pipe(Effect.provide(FetchHttpClient.layer));

const asUsageDriver = (
  reader: ProviderAgentUsageLimitsReader,
  usageDriver: ProviderDriverKind,
): ProviderAgentUsageLimitsReader => ({
  ...reader,
  read: reader.read.pipe(
    Effect.map((limits): ServerProviderUsageLimits => ({ ...limits, usageDriver })),
  ),
});

const readMistral = Effect.fn("ProviderAgentUsageLimitsReaders.readMistral")(function* (
  environment: NodeJS.ProcessEnv,
) {
  const clock = yield* Clock.Clock;
  const platform = yield* HostProcess.Platform;
  const arch = yield* HostProcess.Architecture;
  const runPromise = Effect.runPromiseWith(
    yield* Effect.context<ChildProcessSpawner.ChildProcessSpawner>(),
  );
  const reader = makeMistralUsageLimitsReader({
    now: () => clock.currentTimeMillisUnsafe(),
    readVibePlan: () =>
      runPromise(
        readVibePlanText({
          binaryPath: "",
          env: environment,
          platform,
          arch,
        }),
      ),
  });
  return asUsageDriver(
    {
      read: Effect.promise(async () => reader.read(await readMistralAccount(environment))),
      invalidate: Effect.void,
    },
    ProviderDriverKind.make("mistral"),
  );
});

const readZCode = Effect.fn("ProviderAgentUsageLimitsReaders.readZCode")(function* (
  environment: NodeJS.ProcessEnv,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = environment.HOME ?? environment.USERPROFILE;
  return yield* makeZCodeUsageLimitsReader(environment, home === undefined ? {} : { home }).pipe(
    Effect.provide(FetchHttpClient.layer),
    Effect.provideService(FileSystem.FileSystem, fileSystem),
    Effect.provideService(Path.Path, path),
  );
});

const unsupported = (message: string): ProviderAgentUsageLimitsReader => ({
  read: Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    return makeUnavailableUsageLimits({
      checkedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
      reason: "unsupported",
      message,
    });
  }),
  invalidate: Effect.void,
});

/**
 * Maps an ACP agent id to the quota reader T3 already has for that agent, so
 * an instance created from the ACP registry reports the same quota as its
 * first-party driver.
 */
export const layer = Layer.effect(
  ProviderAgentUsageLimitsReaders,
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const forAgent = Effect.fn("ProviderAgentUsageLimitsReaders.forAgent")(function* (
      agentId: string,
      environment: NodeJS.ProcessEnv,
    ) {
      if (agentId === "devin") {
        return yield* readDevin(environment).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
      }
      if (agentId === "mistral-vibe") {
        return yield* readMistral(environment).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
      }
      if (agentId === "github-copilot-cli" || agentId === "copilot") {
        return makeCopilotUsageLimitsReader(environment);
      }
      if (agentId === "zcode" || agentId === "zcode-acp") {
        return yield* readZCode(environment).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
      }
      if (agentId === "cline") {
        return unsupported(
          "Cline CLI does not publish its account quota outside its interactive UI.",
        );
      }
      if (agentId === "glm-acp-agent") return makeGlmUsageLimitsReader(environment);
      return undefined;
    });
    return { forAgent };
  }),
);
