import type { EnvironmentId, PeerLinkSummary, ProviderSignInSource } from "@t3tools/contracts";
import { DateTime } from "effect";

export interface SignInMachine {
  readonly id: EnvironmentId;
  readonly label: string;
  readonly connected: boolean;
  readonly current: boolean;
  readonly writable: boolean;
  readonly source: ProviderSignInSource | null;
  readonly homes: readonly EnvironmentId[] | null;
}

export interface SignInHome {
  readonly machine: SignInMachine;
  readonly canSend: boolean;
  readonly canShare?: boolean;
  readonly links: readonly PeerLinkSummary[] | null;
}

export function sourceOption(machine: SignInMachine, home: SignInHome) {
  const from = home.machine;
  const link = home.links?.find((item) => item.environmentId === machine.id);
  const issue = () => {
    if (machine.id === from.id) return "self";
    if (!machine.connected || !from.connected) return "offline";
    if (!machine.current || !from.current) return "update";
    if (!machine.writable || !home.canSend) return "permission";
    if (!from.homes?.includes(from.id)) return "homes";
    if (!home.links) return "reading";
    if (!link || link.status === "expired" || link.relinkRequired) return "link";
    if (link.access !== "full-access") return "access";
    if (link.status !== "reachable") return "unreachable";
    if (!machine.homes?.includes(from.id)) return "homes";
    return null;
  };
  return {
    from,
    link,
    issue: issue(),
    canShare: home.canShare ?? home.canSend,
    loaded: home.links !== null,
  };
}
export type SourceOption = ReturnType<typeof sourceOption>;

export function formerSenders(
  target: SignInMachine,
  chosen: SourceOption | null,
  options: readonly SourceOption[],
  homeIds: readonly EnvironmentId[] = [],
) {
  const previous = target.source?.mode === "home" ? target.source.environmentId : null;
  const unlisted = (id: EnvironmentId) =>
    id !== target.id && id !== chosen?.from.id && !options.some((o) => o.from.id === id);
  let pending = previous
    ? unlisted(previous)
    : target.source?.mode === "linked" && homeIds.some(unlisted);
  const release = options.filter((o) => {
    if (o.from.id === chosen?.from.id) return false;
    if (!o.loaded && (o.from.id === previous || target.source?.mode === "linked")) pending = true;
    if (!o.link?.providerLoginSync) return false;
    if (o.from.connected && o.canShare) return true;
    pending = true;
    return false;
  });
  return { pending, release };
}

export function sourceState(machine: SignInMachine, options: readonly SourceOption[]) {
  const saved = machine.source;
  if (!saved || !machine.connected) return { kind: "unknown" } as const;
  if (saved.mode === "off") return { kind: "off" } as const;
  if (saved.mode === "linked")
    return {
      kind: "linked",
      senders: options.filter((option) => option.link?.providerLoginSync),
    } as const;
  const option = options.find((item) => item.from.id === saved.environmentId);
  if (!option) return { kind: "missing" } as const;
  return {
    kind: option.issue ? "blocked" : option.link?.providerLoginSync ? "ready" : "grant",
    option,
  } as const;
}

export function sourceKey(
  target: SignInMachine,
  option: SourceOption | null,
  all: readonly SourceOption[] = [],
) {
  const link = option?.link;
  return JSON.stringify([
    target.id,
    target.source?.mode,
    target.source?.mode === "home" ? target.source.environmentId : null,
    option?.from.id,
    link && DateTime.toEpochMillis(link.linkedAt),
    link?.providerLoginSync,
    option?.issue,
    all.flatMap((item) =>
      item.link?.providerLoginSync
        ? [[item.from.id, DateTime.toEpochMillis(item.link.linkedAt)]]
        : [],
    ),
  ]);
}
