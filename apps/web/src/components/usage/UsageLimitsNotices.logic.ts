import type { EnvironmentId, ProviderDriverKind } from "@t3tools/contracts";
import type { LimitPresentations } from "@t3tools/shared/usageLimits";
import {
  isVisibleLimitNoticeKind,
  type LimitNoticeEntry,
  type LimitNoticeKind,
} from "@t3tools/shared/usageLimitsCopy";

import { providerClients } from "../settings/providerDriverMeta";

/**
 * Usage-access rows the signed-in client can actually answer on each environment. An explicit
 * denial stays denied, and a client without provider management cannot turn an unasked row urgent.
 */
export function actionableUsageAccessKeys(
  presentations: LimitPresentations,
  manageable: ReadonlySet<EnvironmentId>,
): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const [environmentId, presentation] of presentations) {
    if (!manageable.has(environmentId)) continue;
    const config = presentation.serverConfig;
    if (config === null) continue;
    const instances = config.settings?.providerInstances;
    for (const provider of config.providers ?? []) {
      if (!provider.usageLimits?.needsUsageAccess) continue;
      if (instances?.[provider.instanceId]?.usageAccess !== undefined) continue;
      keys.add(`${environmentId}\u0000${provider.instanceId}`);
    }
  }
  return keys;
}

const KIND_ORDER: readonly LimitNoticeKind[] = [
  "failedToRun",
  "signedOut",
  "installMissing",
  "notSetUp",
  "informational",
];

export interface LimitNoticeMachine {
  readonly environmentId: string;
  readonly label: string;
  readonly entries: readonly LimitNoticeEntry[];
}

export interface LimitNoticeGroup {
  readonly key: string;
  readonly driver: ProviderDriverKind | undefined;
  readonly label: string;
  /** The one problem the row leads with: the most urgent, on the first machine that has it. */
  readonly primary: LimitNoticeEntry;
  /** Other problems behind the primary one; informational notes are not problems. */
  readonly more: number;
  /** A failure or sign-out somewhere, rather than only setup gaps or notes. */
  readonly urgent: boolean;
  /** Some account here can take its sign-in from a linked machine. */
  readonly syncCovered: boolean;
  readonly machines: readonly LimitNoticeMachine[];
}

const rank = (kind: LimitNoticeKind) => KIND_ORDER.indexOf(kind);

/**
 * While another selected machine runs the same provider, a sign-out here, or a built-in default
 * nobody set up failing here, is setup to finish, not a usage problem: it waits in the setup list.
 */
const isUrgentKind = (entry: LimitNoticeEntry) =>
  isVisibleLimitNoticeKind(entry.kind) &&
  !(entry.readyElsewhere && (entry.kind === "signedOut" || !entry.configured));

/**
 * Rows nobody can act on from Usage: an uninstalled or unset built-in default nobody chose, or a
 * copy that already works on another machine and has no sign-in to sync. They stay in Settings.
 */
const isNoisy = (entry: LimitNoticeEntry) =>
  (!entry.configured && (entry.kind === "installMissing" || entry.kind === "notSetUp")) ||
  (entry.readyElsewhere &&
    !isUrgentKind(entry) &&
    !(entry.kind === "signedOut" && entry.syncCovered));

function groupKey(entry: LimitNoticeEntry): string {
  if (entry.driver === undefined) return `subject:${entry.subject}`;
  // Each ACP agent is its own provider, as in provider settings.
  if (entry.driver === "acpRegistry") return `acpRegistry:${entry.subject}`;
  return entry.driver;
}

function groupLabel(entry: LimitNoticeEntry): string {
  if (entry.driver === undefined || entry.driver === "acpRegistry") return entry.subject;
  return providerClients.get(entry.driver)?.label ?? entry.subject;
}

/** One group per provider across machines, urgent groups first, in the order providers appear. */
export function groupLimitNotices(
  entries: readonly LimitNoticeEntry[],
  /** Has a one-click fix on Usage itself, so it is raised even where it would otherwise be quiet. */
  actionable: (entry: LimitNoticeEntry) => boolean = () => false,
): {
  readonly urgent: readonly LimitNoticeGroup[];
  readonly quiet: readonly LimitNoticeGroup[];
  /** Machines that appear only in quiet groups' entries, for the collapsed summary. */
  readonly quietMachines: number;
  /** Machines with any notice still shown. */
  readonly machines: number;
} {
  const isUrgent = (entry: LimitNoticeEntry) => actionable(entry) || isUrgentKind(entry);
  const byKey = new Map<string, LimitNoticeEntry[]>();
  const shownMachines = new Set<string>();
  for (const entry of entries) {
    if (!actionable(entry) && isNoisy(entry)) continue;
    shownMachines.add(entry.environmentId);
    const key = groupKey(entry);
    const list = byKey.get(key) ?? [];
    list.push(entry);
    byKey.set(key, list);
  }
  const groups: LimitNoticeGroup[] = [];
  for (const [key, list] of byKey) {
    const machines: Array<{ environmentId: string; label: string; entries: LimitNoticeEntry[] }> =
      [];
    for (const entry of list) {
      const machine = machines.find((candidate) => candidate.environmentId === entry.environmentId);
      if (machine) machine.entries.push(entry);
      else
        machines.push({
          environmentId: entry.environmentId,
          label: entry.environmentLabel,
          entries: [entry],
        });
    }
    const primary = list.reduce((best, entry) =>
      isUrgent(entry) !== isUrgent(best)
        ? isUrgent(entry)
          ? entry
          : best
        : rank(entry.kind) < rank(best.kind)
          ? entry
          : best,
    );
    const problems = list.filter((entry) => entry.kind !== "informational").length;
    groups.push({
      key,
      driver: list[0]!.driver,
      label: groupLabel(list[0]!),
      primary,
      more: Math.max(0, problems - (primary.kind === "informational" ? 0 : 1)),
      urgent: list.some(isUrgent),
      syncCovered: list.some((entry) => entry.kind === "signedOut" && entry.syncCovered),
      machines,
    });
  }
  const urgent = groups.filter((group) => group.urgent);
  const quiet = groups.filter((group) => !group.urgent);
  const quietMachines = new Set(
    quiet.flatMap((group) => group.machines.map((machine) => machine.environmentId)),
  ).size;
  return { urgent, quiet, quietMachines, machines: shownMachines.size };
}
