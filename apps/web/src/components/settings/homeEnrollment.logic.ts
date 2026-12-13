import {
  type EnvironmentId,
  type PeerLinkSummary,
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
      DateTime.toEpochMillis(shown.linkedAt) === DateTime.toEpochMillis(now.linkedAt) &&
      peerLinkProviderLoginSync(shown) === peerLinkProviderLoginSync(now)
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
  /** Machines the owner marked "Don't sync": sign-ins are never turned on for them. */
  readonly excludedSyncTargets: ReadonlyArray<EnvironmentId>;
  /** The owner's separate consent to send provider sign-ins to the named machines. */
  readonly shareConsent: boolean;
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
    | "source-unavailable"
    | "destination-unavailable";
}

export interface SyncTarget {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly currentlySyncing: boolean;
}

export interface HomeEnrollmentPlan {
  /** Each chosen home and each known trusted destination, in the order they will be written. */
  readonly settings: ReadonlyArray<SettingsEnrollmentItem>;
  /** Only with separate consent, only from an enrolled chosen home to an enrolled destination. */
  readonly syncEnable: ReadonlyArray<SyncEnrollmentItem>;
  /** Turning off stays possible after a home is removed, and for an explicit "Don't sync". */
  readonly syncDisable: ReadonlyArray<SyncEnrollmentItem>;
  readonly syncBlocked: ReadonlyArray<BlockedSyncEnrollmentItem>;
  /** The machines sign-ins could be sent to, for the per-machine "Don't sync" choice. */
  readonly targets: ReadonlyArray<SyncTarget>;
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

const sameHomeIds = (
  left: ReadonlyArray<EnvironmentId>,
  right: ReadonlyArray<EnvironmentId>,
): boolean => left.length === right.length && left.every((id, index) => id === right[index]);

/**
 * Targets excluded by default when home mode is already saved: a machine sign-ins are not already
 * being sent to stays out until the owner deliberately un-excludes it, so reopening the picker
 * can never re-enable an earlier "Don't sync" by accident. With no saved homes there is nothing
 * to retain, and consent alone may include a machine for the first time.
 */
export function defaultExcludedSyncTargets(input: {
  readonly linksByHost: ReadonlyArray<EnrollmentHostLinks>;
  readonly previouslyChosenHomes: ReadonlyArray<EnvironmentId>;
}): ReadonlyArray<EnvironmentId> {
  if (input.previouslyChosenHomes.length === 0) return [];
  const targets = new Set<EnvironmentId>();
  const syncing = new Set<EnvironmentId>();
  for (const hostLinks of input.linksByHost) {
    if (hostLinks.state !== "loaded") continue;
    for (const link of hostLinks.links) {
      if (link.access !== "full-access") continue;
      targets.add(link.environmentId);
      if (peerLinkProviderLoginSync(link)) syncing.add(link.environmentId);
    }
  }
  return [...targets].filter((targetId) => !syncing.has(targetId));
}

export function planHomeEnrollment(input: HomeEnrollmentInput): HomeEnrollmentPlan {
  const machinesById = new Map(input.machines.map((machine) => [machine.environmentId, machine]));
  const selected = new Set(input.selectedHomes);
  const excluded = new Set(input.excludedSyncTargets);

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
  const targetsById = new Map<EnvironmentId, SyncTarget>();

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
      // Only a full-access link may ever carry provider sign-ins.
      if (link.access !== "full-access") continue;
      const syncing = peerLinkProviderLoginSync(link);
      const target = targetsById.get(link.environmentId) ?? {
        environmentId: link.environmentId,
        label: link.label,
        currentlySyncing: false,
      };
      targetsById.set(link.environmentId, {
        ...target,
        currentlySyncing: target.currentlySyncing || syncing,
      });

      const item: SyncEnrollmentItem = {
        hostId: hostLinks.hostId,
        hostLabel: hostLinks.hostLabel,
        targetId: link.environmentId,
        targetLabel: link.label,
      };
      // A chosen or just-removed home's full-access destinations are trusted destinations to
      // enroll (removed homes' workers get the reduced/cleared list too). Nothing is planned
      // for a machine only an uncertain list or an unrelated machine mentions.
      const destinationItem =
        hostChosen || previously.has(hostLinks.hostId)
          ? planSettingsFor(link.environmentId)
          : undefined;

      const turningOff = syncing && (excluded.has(link.environmentId) || !hostChosen);
      const turningOn =
        input.shareConsent && hostChosen && !excluded.has(link.environmentId) && !syncing;
      if (!turningOff && !turningOn) continue;
      if (!hostKnown) {
        syncBlocked.push({ ...item, enabled: !turningOff, reason: "unknown-host" });
      } else if (!hostLinks.canSetLoginSync) {
        syncBlocked.push({ ...item, enabled: !turningOff, reason: "no-permission" });
      } else if (turningOff) {
        syncDisable.push(item);
      } else {
        // Enabling needs positive authority on both ends: a known, online, readable source
        // that will hold the chosen roster, and the same for the destination.
        const source = machinesById.get(hostLinks.hostId);
        const destination = machinesById.get(link.environmentId);
        const sourceItem = settingsById.get(hostLinks.hostId);
        if (
          source === undefined ||
          !source.connected ||
          source.currentHomeIds === null ||
          sourceItem?.kind === "blocked"
        ) {
          syncBlocked.push({ ...item, enabled: true, reason: "source-unavailable" });
        } else if (
          destination === undefined ||
          !destination.known ||
          !destination.connected ||
          destination.currentHomeIds === null ||
          destinationItem?.kind === "blocked"
        ) {
          syncBlocked.push({ ...item, enabled: true, reason: "destination-unavailable" });
        } else {
          syncEnable.push(item);
        }
      }
    }
  }

  return {
    settings,
    syncEnable,
    syncDisable,
    syncBlocked,
    targets: [...targetsById.values()],
    loadingHosts,
    refreshingHosts,
    uncertainHosts,
  };
}
