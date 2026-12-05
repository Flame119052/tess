import type {
  TessEntityHost,
  TessModelPlacementRule,
  TessModelPlacementSettings,
  TtsOutputTierId,
} from "@t3tools/contracts";

export type TessModelPlacementRole = keyof TessModelPlacementSettings;

export type TessModelPlacementDecision =
  | { readonly type: "local"; readonly reason: string }
  | { readonly type: "host"; readonly host: TessEntityHost };

const approvedReachablePeer = (host: TessEntityHost, localHostId: string) =>
  host.hostId !== localHostId &&
  host.environmentId !== null &&
  host.reachable &&
  host.machineSetup?.approved === true;

const tierReady = (host: TessEntityHost, tierId: TtsOutputTierId | undefined) =>
  tierId === undefined ||
  host.machineSetup?.ttsTiers.some((tier) => tier.tierId === tierId && tier.ready) === true;

const memoryPercent = (host: TessEntityHost | undefined) => host?.resources?.memoryPercent;

/**
 * Chooses an execution host without ever moving microphone-local work. `auto` is deliberately
 * conservative: it offloads only when the local host is pressured and an approved peer is clearly
 * less loaded. A named host is an explicit owner decision and does not need to win that comparison.
 */
export function decideTessModelPlacement(input: {
  readonly placement: TessModelPlacementSettings;
  readonly role: TessModelPlacementRole;
  readonly hosts: ReadonlyArray<TessEntityHost>;
  readonly localHostId: string;
  readonly ttsTierId?: TtsOutputTierId;
}): TessModelPlacementDecision {
  const rule: TessModelPlacementRule = input.placement[input.role];
  if (rule.mode === "local") return { type: "local", reason: "placement is local" };

  const eligible = input.hosts.filter(
    (host) =>
      approvedReachablePeer(host, input.localHostId) &&
      (input.role !== "tts" || tierReady(host, input.ttsTierId)),
  );

  if (rule.mode === "host") {
    if (rule.hostId === null) return { type: "local", reason: "no execution host is named" };
    if (rule.hostId === input.localHostId) {
      return { type: "local", reason: "the named execution host is this machine" };
    }
    const host = eligible.find(
      (candidate) => candidate.hostId === rule.hostId || candidate.environmentId === rule.hostId,
    );
    return host === undefined
      ? { type: "local", reason: "the named execution host is not approved, reachable, and ready" }
      : { type: "host", host };
  }

  const local = input.hosts.find((host) => host.hostId === input.localHostId);
  const localMemory = memoryPercent(local);
  if (localMemory === undefined || localMemory < 70) {
    return { type: "local", reason: "this machine is not under enough memory pressure" };
  }
  const host = eligible
    .filter((candidate) => {
      const candidateMemory = memoryPercent(candidate) ?? 50;
      return candidateMemory < 85 && candidateMemory + 10 <= localMemory;
    })
    .sort((left, right) => (memoryPercent(left) ?? 50) - (memoryPercent(right) ?? 50))[0];
  return host === undefined
    ? { type: "local", reason: "no approved peer is ready and clearly less loaded" }
    : { type: "host", host };
}
