import { fit } from "../context/budget.ts";
import { sha256 } from "../ledger/HashChainLedger.ts";

export interface FleetEntry {
  host: string;
  threadId: string;
  repository: string;
  worktree: string;
  branch: string;
  status: string;
  /** Repository-relative paths, so Mac and Dell checkouts compare equally. */
  files: readonly string[];
}
const key = (e: FleetEntry) => JSON.stringify([e.host, e.threadId]);
const label = (s: string, n: number) => fit(s.replace(/\s+/g, " "), n);
function line(e: FleetEntry) {
  return `${label(e.host, 5)} ${sha256(e.threadId).slice(0, 6)} ${label(e.branch, 11)} ${label(e.status, 8)}`;
}
export function fleetDigest(active: readonly FleetEntry[], prior?: readonly FleetEntry[]) {
  const previous = new Map(prior?.map((e) => [key(e), line(e)]));
  const lines: string[] = [];
  for (const e of [...active].sort((a, b) => key(a).localeCompare(key(b)))) {
    const summary = line(e);
    if (previous.get(key(e)) !== summary) lines.push(summary);
    previous.delete(key(e));
  }
  for (const k of [...previous.keys()].sort()) lines.push(`done ${previous.get(k)}`);
  return fit(lines.join("\n"), 350);
}

export function fileOverlaps(active: readonly FleetEntry[]) {
  const conflicts: { kind: "overlap"; file: string; left: FleetEntry; right: FleetEntry }[] = [];
  const byPath = new Map<string, FleetEntry[]>();
  for (const right of active) {
    for (const file of new Set(right.files)) {
      const k = JSON.stringify([right.repository, file]);
      const peers = byPath.get(k) ?? [];
      for (const left of peers) {
        if (key(left) !== key(right)) conflicts.push({ kind: "overlap", file, left, right });
      }
      peers.push(right);
      byPath.set(k, peers);
    }
  }
  return conflicts;
}
