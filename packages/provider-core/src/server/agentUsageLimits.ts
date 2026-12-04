import type { ServerProviderUsageLimits } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

/** A quota reader for an agent hosted by another provider, such as an ACP registry agent. */
export interface ProviderAgentUsageLimitsReader {
  readonly read: Effect.Effect<ServerProviderUsageLimits>;
  /** Drops any cached reading so the next `read` probes again. */
  readonly invalidate: Effect.Effect<void>;
}

export interface ProviderAgentUsageLimitsReadersShape {
  /**
   * The quota reader for the agent an instance hosts, or undefined when T3 has none for it.
   * The environment is the instance's own, so two accounts never share a reading.
   */
  readonly forAgent: (
    agentId: string,
    environment: NodeJS.ProcessEnv,
  ) => Effect.Effect<ProviderAgentUsageLimitsReader | undefined>;
}

/** Defaults to no readers: a driver that hosts agents stays quota-less unless the host maps one. */
export class ProviderAgentUsageLimitsReaders extends Context.Reference<ProviderAgentUsageLimitsReadersShape>(
  "t3/provider/AgentUsageLimitsReaders",
  { defaultValue: () => ({ forAgent: () => Effect.undefined }) },
) {}
