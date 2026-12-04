import { makeDevinUsageLimitsReader } from "@t3tools/provider-devin/server";
import {
  ProviderAgentUsageLimitsReaders,
  type ProviderAgentUsageLimitsReader,
} from "@t3tools/provider-core/server/agentUsageLimits";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

/**
 * Hosted agents whose quota T3 can read itself. The ACP registry hosts many
 * agents, but only a few publish a first-party quota source.
 */
const readDevin = (
  environment: NodeJS.ProcessEnv,
): Effect.Effect<ProviderAgentUsageLimitsReader, never, FileSystem.FileSystem | Path.Path> =>
  makeDevinUsageLimitsReader(environment).pipe(Effect.provide(FetchHttpClient.layer));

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
    const forAgent = Effect.fn("ProviderAgentUsageLimitsReaders.forAgent")(function* (
      agentId: string,
      environment: NodeJS.ProcessEnv,
    ) {
      if (agentId !== "devin") return undefined;
      return yield* readDevin(environment).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      );
    });
    return { forAgent };
  }),
);
