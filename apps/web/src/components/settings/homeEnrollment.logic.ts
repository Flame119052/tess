import {
  type EnvironmentId,
  type PeerLinkSummary,
  type ProviderSignInSource,
  peerLinkProviderLoginSync,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

export interface EnrollmentMachine {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  /** Saved in this app, so its server can be written through its own RPC path. */
  readonly known: boolean;
  readonly connected: boolean;
  /** Its own home list as read, or null when it could not be read. */
  readonly currentHomeIds: ReadonlyArray<EnvironmentId> | null;
  readonly signInSource?: ProviderSignInSource | undefined;
  readonly canWriteSettings: boolean;
}

export interface EnrollmentHostLinks {
  readonly hostId: EnvironmentId;
  readonly hostLabel: string;
  /** The host's session may call the set-provider-login-sync command. */
  readonly canSetLoginSync: boolean;
  /**
   * Whether this host's link list was read. Only "loaded" lists plan link changes or trusted
   * destinations; "loading"/"refreshing"/"error" lists plan nothing for that host (its own
   * settings are still planned through the machine entry).
   */
  readonly state: "loaded" | "loading" | "refreshing" | "error";
  readonly links: ReadonlyArray<PeerLinkSummary>;
}

export function matchesEnrollmentPreview(
  preview: EnrollmentHostLinks,
  current: ReadonlyArray<PeerLinkSummary>,
) {
  if (preview.state !== "loaded" || preview.links.length !== current.length) return false;
  const links = new Map(current.map((link) => [link.environmentId, link]));
  return preview.links.every((shown) => {
    const now = links.get(shown.environmentId);
    return (
      now !== undefined &&
      shown.access === now.access &&
      shown.status === now.status &&
      shown.relinkRequired === now.relinkRequired &&
      shown.providerLoginSync === now.providerLoginSync &&
      DateTime.Equivalence(shown.expiresAt, now.expiresAt) &&
      DateTime.Equivalence(shown.linkedAt, now.linkedAt)
    );
  });
}

export interface HomeEnrollmentInput {
  readonly machines: ReadonlyArray<EnrollmentMachine>;
  /** The owner's chosen home machines, in row order. The same list goes to every machine. */
  readonly selectedHomes: ReadonlyArray<EnvironmentId>;
  /** The roster saved before this edit. Its machines are re-enrolled when it is reduced/cleared. */
  readonly previouslyChosenHomes: ReadonlyArray<EnvironmentId>;
  /** Link lists for the relevant hosts: chosen homes and homes chosen before this edit. */
  readonly linksByHost: ReadonlyArray<EnrollmentHostLinks>;
  readonly signInChoices: ReadonlyArray<SignInChoice>;
}

export interface SignInChoice {
  readonly hostId: EnvironmentId;
  readonly targetId: EnvironmentId;
  readonly linkedAt: number;
  readonly enabled: boolean;
}

export function sameRoute(
  left: Pick<SignInChoice, "hostId" | "targetId">,
  right: Pick<SignInChoice, "hostId" | "targetId">,
) {
  return left.hostId === right.hostId && left.targetId === right.targetId;
}

export type SettingsBlockedReason =
  | "unknown-machine"
  | "not-connected"
  | "no-permission"
  | "uncertain-settings";

export type SettingsEnrollmentItem =
  | {
      readonly kind: "write";
      readonly environmentId: EnvironmentId;
      readonly label: string;
      readonly homeIds: ReadonlyArray<EnvironmentId>;
    }
  | { readonly kind: "already"; readonly environmentId: EnvironmentId; readonly label: string }
  | {
      readonly kind: "blocked";
      readonly environmentId: EnvironmentId;
      readonly label: string;
      readonly reason: SettingsBlockedReason;
    };

export interface SyncEnrollmentItem {
  readonly hostId: EnvironmentId;
  readonly hostLabel: string;
  readonly targetId: EnvironmentId;
  readonly targetLabel: string;
}

export interface BlockedSyncEnrollmentItem extends SyncEnrollmentItem {
  /** Whether this was trying to turn sending on (`true`) or off (`false`). */
  readonly enabled: boolean;
  readonly reason:
    | "no-permission"
    | "unknown-host"
    | "link-unavailable"
    | "link-changed"
    | "update-required"
    | "full-access-required"
    | "source-unavailable"
    | "source-restricted"
    | "destination-unavailable";
}

export interface SignInRoute extends SyncEnrollmentItem {
  readonly link: PeerLinkSummary;
  readonly enabled: boolean;
  readonly blocked: BlockedSyncEnrollmentItem["reason"] | null;
}

export interface HomeEnrollmentPlan {
  /** Each chosen home and each known trusted destination, in the order they will be written. */
  readonly settings: ReadonlyArray<SettingsEnrollmentItem>;
  /** Only with separate consent, only from an enrolled chosen home to an enrolled destination. */
  readonly syncEnable: ReadonlyArray<SyncEnrollmentItem>;
  /** Turning off stays possible even if a home is removed or a link expires. */
  readonly syncDisable: ReadonlyArray<SyncEnrollmentItem>;
  readonly syncBlocked: ReadonlyArray<BlockedSyncEnrollmentItem>;
  readonly routes: ReadonlyArray<SignInRoute>;
  /** Hosts whose links are still being read for the first time: link changes wait. */
  readonly loadingHosts: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>;
  /** Hosts whose links are refreshing: stale lists plan no link changes. */
  readonly refreshingHosts: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>;
  /** Hosts whose links could not be read: link changes for them are skipped this save. */
  readonly uncertainHosts: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>;
}

export const sameHomeIds = (
  left: ReadonlyArray<EnvironmentId>,
  right: ReadonlyArray<EnvironmentId>,
): boolean => left.length === right.length && left.every((id, index) => id === right[index]);

export function signInChoice(route: SignInRoute, enabled: boolean): SignInChoice {
  return {
    hostId: route.hostId,
    targetId: route.targetId,
    linkedAt: DateTime.toEpochMillis(route.link.linkedAt),
    enabled,
  };
}

function enableBlock(
  source: EnrollmentMachine | undefined,
  destination: EnrollmentMachine | undefined,
  link: PeerLinkSummary,
  settings: ReadonlyMap<EnvironmentId, SettingsEnrollmentItem>,
): BlockedSyncEnrollmentItem["reason"] | null {
  if (link.access !== "full-access") return "full-access-required";
  if (link.relinkRequired || link.status !== "reachable") return "link-unavailable";
  if (link.providerLoginSync === undefined) return "update-required";
  if (
    !source?.connected ||
    source.currentHomeIds === null ||
    settings.get(source.environmentId)?.kind === "blocked"
  )
    return "source-unavailable";
  if (
    !destination?.known ||
    !destination.connected ||
    destination.currentHomeIds === null ||
    settings.get(destination.environmentId)?.kind === "blocked"
  )
    return "destination-unavailable";
  const accepted = destination.signInSource;
  if (
    accepted?.mode === "off" ||
    (accepted?.mode === "home" && accepted.environmentId !== source.environmentId)
  )
    return "source-restricted";
  return null;
}

export function planHomeEnrollment(input: HomeEnrollmentInput): HomeEnrollmentPlan {
  const machinesById = new Map(input.machines.map((machine) => [machine.environmentId, machine]));
  const selected = new Set(input.selectedHomes);
  const pending = new Set(input.signInChoices);

  const settings: SettingsEnrollmentItem[] = [];
  const settingsById = new Map<EnvironmentId, SettingsEnrollmentItem>();
  const planSettingsFor = (environmentId: EnvironmentId): SettingsEnrollmentItem => {
    const existing = settingsById.get(environmentId);
    if (existing !== undefined) return existing;
    const machine = machinesById.get(environmentId);
    const label = machine?.label ?? environmentId;
    const item: SettingsEnrollmentItem =
      machine === undefined || !machine.known
        ? { kind: "blocked", environmentId, label, reason: "unknown-machine" }
        : machine.currentHomeIds !== null &&
            sameHomeIds(machine.currentHomeIds, input.selectedHomes)
          ? { kind: "already", environmentId, label }
          : machine.currentHomeIds === null
            ? { kind: "blocked", environmentId, label, reason: "uncertain-settings" }
            : !machine.connected
              ? { kind: "blocked", environmentId, label, reason: "not-connected" }
              : !machine.canWriteSettings
                ? { kind: "blocked", environmentId, label, reason: "no-permission" }
                : { kind: "write", environmentId, label, homeIds: input.selectedHomes };
    settings.push(item);
    settingsById.set(environmentId, item);
    return item;
  };

  // Chosen homes first, in the owner's order, then homes from the saved roster being reduced.
  for (const environmentId of input.selectedHomes) planSettingsFor(environmentId);
  for (const environmentId of input.previouslyChosenHomes) planSettingsFor(environmentId);
  const previously = new Set(input.previouslyChosenHomes);

  const syncEnable: SyncEnrollmentItem[] = [];
  const syncDisable: SyncEnrollmentItem[] = [];
  const syncBlocked: BlockedSyncEnrollmentItem[] = [];
  const loadingHosts: HomeEnrollmentPlan["loadingHosts"][number][] = [];
  const refreshingHosts: HomeEnrollmentPlan["refreshingHosts"][number][] = [];
  const uncertainHosts: HomeEnrollmentPlan["uncertainHosts"][number][] = [];
  const routes: SignInRoute[] = [];

  for (const hostLinks of input.linksByHost) {
    if (hostLinks.state === "loading") {
      loadingHosts.push({ environmentId: hostLinks.hostId, label: hostLinks.hostLabel });
      continue;
    }
    if (hostLinks.state === "refreshing") {
      refreshingHosts.push({ environmentId: hostLinks.hostId, label: hostLinks.hostLabel });
      continue;
    }
    if (hostLinks.state !== "loaded") {
      uncertainHosts.push({ environmentId: hostLinks.hostId, label: hostLinks.hostLabel });
      continue;
    }
    const hostChosen = selected.has(hostLinks.hostId);
    const hostKnown = machinesById.get(hostLinks.hostId)?.known === true;
    for (const link of hostLinks.links) {
      const source = machinesById.get(hostLinks.hostId);
      const destination = machinesById.get(link.environmentId);
      const item: SyncEnrollmentItem = {
        hostId: hostLinks.hostId,
        hostLabel: hostLinks.hostLabel,
        targetId: link.environmentId,
        targetLabel: destination?.label ?? link.label,
      };
      if (
        (hostChosen || previously.has(hostLinks.hostId)) &&
        link.access === "full-access" &&
        !link.relinkRequired &&
        link.status !== "expired"
      )
        planSettingsFor(link.environmentId);

      const saved = peerLinkProviderLoginSync(link);
      const choice = input.signInChoices.find(
        (entry) =>
          sameRoute(entry, item) && entry.linkedAt === DateTime.toEpochMillis(link.linkedAt),
      );
      if (choice) pending.delete(choice);
      const enabled = hostChosen && (choice?.enabled ?? saved);
      const blocked = !hostKnown
        ? "unknown-host"
        : !hostLinks.canSetLoginSync
          ? "no-permission"
          : saved
            ? null
            : enableBlock(source, destination, link, settingsById);
      if (hostChosen) routes.push({ ...item, link, enabled, blocked });
      if (enabled === saved) continue;
      if (blocked !== null) syncBlocked.push({ ...item, enabled, reason: blocked });
      else if (enabled) syncEnable.push(item);
      else syncDisable.push(item);
    }
  }
  // A refreshed or replaced grant never inherits consent from a previous pairing.
  for (const choice of pending) {
    if (!selected.has(choice.hostId)) continue;
    syncBlocked.push({
      hostId: choice.hostId,
      hostLabel: machinesById.get(choice.hostId)?.label ?? choice.hostId,
      targetId: choice.targetId,
      targetLabel: machinesById.get(choice.targetId)?.label ?? choice.targetId,
      enabled: choice.enabled,
      reason: "link-changed",
    });
  }

  return {
    settings,
    syncEnable,
    syncDisable,
    syncBlocked,
    routes,
    loadingHosts,
    refreshingHosts,
    uncertainHosts,
  };
}

export function enrollmentNeedsRetry(
  plan: HomeEnrollmentPlan,
  changedHomes: boolean,
  removedHomes: ReadonlyArray<EnvironmentId>,
): boolean {
  if (plan.syncBlocked.length > 0) return true;
  if (changedHomes && plan.settings.some((item) => item.kind === "blocked")) return true;
  return [...plan.loadingHosts, ...plan.refreshingHosts, ...plan.uncertainHosts].some((host) =>
    removedHomes.includes(host.environmentId),
  );
}
