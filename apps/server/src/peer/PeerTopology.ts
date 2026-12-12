import type { EnvironmentId } from "@t3tools/contracts";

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

/**
 * Whether this machine may create outgoing links, by hand or by offer: a
 * worker's links are made by the home machines linking to it, never here.
 */
export const peerLinkMayCreate = (
  self: EnvironmentId,
  homeEnvironmentIds: ReadonlyArray<EnvironmentId>,
): boolean => peerTopologyKind(self, homeEnvironmentIds) !== "worker";

/** Whether this machine may start an automatic introduction. */
export const autoLinkMayIntroduce = peerLinkMayCreate;

/**
 * Which machines of a pair an introduction delivers an offer to. The mesh
 * links both ways; in a configured fleet the enrolled side links to the
 * worker and the worker is never preflighted or offered, so a home ↔ worker
 * pair makes only the home→worker link, and worker ↔ worker makes none.
 */
export type AutoLinkOfferRecipients = "both" | "member" | "next" | "none";

export const autoLinkOfferRecipients = (
  self: EnvironmentId,
  homeEnvironmentIds: ReadonlyArray<EnvironmentId>,
  member: EnvironmentId,
  next: EnvironmentId,
): AutoLinkOfferRecipients => {
  const kind = peerTopologyKind(self, homeEnvironmentIds);
  if (kind === "worker") return "none";
  if (kind === "legacy") return "both";
  const memberHome = homeEnvironmentIds.includes(member);
  const nextHome = homeEnvironmentIds.includes(next);
  if (memberHome === nextHome) return memberHome ? "both" : "none";
  return memberHome ? "member" : "next";
};

/**
 * Whether this machine may take an offer carried over `via`'s link: a worker
 * takes none, and a configured machine takes one only when the offering link
 * is to an enrolled home machine.
 */
export const autoLinkMayReceive = (
  self: EnvironmentId,
  homeEnvironmentIds: ReadonlyArray<EnvironmentId>,
  via: EnvironmentId,
): boolean => {
  const kind = peerTopologyKind(self, homeEnvironmentIds);
  return kind === "legacy" || (kind === "home" && homeEnvironmentIds.includes(via));
};
