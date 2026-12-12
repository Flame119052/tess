import type { EnvironmentId } from "@t3tools/contracts";

/** Empty keeps legacy introductions. Once configured, only enrolled homes introduce peers. */
export type PeerTopologyKind = "legacy" | "home" | "worker";

export const peerTopologyKind = (
  self: EnvironmentId,
  homeEnvironmentIds: ReadonlyArray<EnvironmentId>,
): PeerTopologyKind =>
  homeEnvironmentIds.length === 0
    ? "legacy"
    : homeEnvironmentIds.includes(self)
      ? "home"
      : "worker";

/** Whether this machine may start an automatic introduction at all. */
export const autoLinkMayIntroduce = (
  self: EnvironmentId,
  homeEnvironmentIds: ReadonlyArray<EnvironmentId>,
): boolean => peerTopologyKind(self, homeEnvironmentIds) !== "worker";

/** Whether this machine may introduce `member` and `next` to each other. */
export const autoLinkPairAllowed = (
  self: EnvironmentId,
  homeEnvironmentIds: ReadonlyArray<EnvironmentId>,
  member: EnvironmentId,
  next: EnvironmentId,
): boolean => {
  const kind = peerTopologyKind(self, homeEnvironmentIds);
  return (
    kind === "legacy" ||
    (kind === "home" && homeEnvironmentIds.includes(member) && homeEnvironmentIds.includes(next))
  );
};

/**
 * Whether this machine may take an offer that links it to `new`, carried over
 * `via`'s link. A worker refuses every offer; a home machine refuses any offer
 * that was not made between two enrolled machines.
 */
export const autoLinkMayReceive = (
  self: EnvironmentId,
  homeEnvironmentIds: ReadonlyArray<EnvironmentId>,
  via: EnvironmentId,
  next: EnvironmentId,
): boolean => {
  const kind = peerTopologyKind(self, homeEnvironmentIds);
  return (
    kind === "legacy" ||
    (kind === "home" && homeEnvironmentIds.includes(via) && homeEnvironmentIds.includes(next))
  );
};
