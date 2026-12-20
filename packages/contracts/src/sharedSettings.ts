import * as Schema from "effect/Schema";

export const SHARED_SERVER_SETTING_KEYS = [
  "continueThreadsAfterServerUpdate",
  "sidebarAutoSettleAfterDays",
  "sidebarAutoSettleOnMerge",
  "autoResumeLimitedThreads",
  "snoozeLimitedThreads",
  "snoozePresets",
  "usageLimitWindowVisibility",
  "newWorktreesStartFromOrigin",
  "sourceControlWritingStyle",
  "textGenerationModelSelection",
] as const;

const SharedSettingEditFields = {
  origin: Schema.String,
  timestamp: Schema.Number,
  clock: Schema.Record(Schema.String, Schema.Int),
  home: Schema.Boolean,
};
export const SharedSettingRival = Schema.Struct({
  ...SharedSettingEditFields,
  value: Schema.Unknown,
});
export const SharedSettingRevision = Schema.Struct({
  ...SharedSettingEditFields,
  editClock: Schema.optionalKey(Schema.Record(Schema.String, Schema.Int)),
  rivals: Schema.optionalKey(Schema.Array(SharedSettingRival)),
});
export type SharedSettingRevision = typeof SharedSettingRevision.Type;
const validClock = (clock: Readonly<Record<string, number>>) =>
  Object.keys(clock).length <= 64 &&
  Object.entries(clock).every(
    ([node, count]) =>
      node.length > 0 && node.length <= 128 && Number.isSafeInteger(count) && count > 0,
  );
const clockWithin = (
  clock: Readonly<Record<string, number>>,
  observed: Readonly<Record<string, number>>,
) =>
  validClock(clock) &&
  Object.entries(clock).every(([node, count]) => count <= (observed[node] ?? 0));
const causallyDominates = (
  a: Readonly<Record<string, number>>,
  b: Readonly<Record<string, number>>,
) => {
  const nodes = new Set([...Object.keys(a), ...Object.keys(b)]);
  return (
    [...nodes].every((node) => (a[node] ?? 0) >= (b[node] ?? 0)) &&
    [...nodes].some((node) => (a[node] ?? 0) > (b[node] ?? 0))
  );
};
const hasConcurrentRivals = (revision: SharedSettingRevision) => {
  const rivals = revision.rivals ?? [];
  if (rivals.length === 0) return true;
  if (revision.editClock === undefined) return false;
  const edits = [{ origin: revision.origin, clock: revision.editClock }, ...rivals];
  const ids = new Set(edits.map((edit) => JSON.stringify([edit.origin, edit.clock[edit.origin]])));
  return (
    ids.size === edits.length &&
    edits.every((edit, index) =>
      edits.every(
        (other, otherIndex) => index === otherIndex || !causallyDominates(edit.clock, other.clock),
      ),
    )
  );
};
export const SharedSettingsRevisions = Schema.Record(Schema.String, SharedSettingRevision).check(
  Schema.makeFilter((revisions) =>
    Object.entries(revisions).every(
      ([key, revision]) =>
        (SHARED_SERVER_SETTING_KEYS as readonly string[]).includes(key) &&
        revision.origin.length > 0 &&
        revision.origin.length <= 128 &&
        Number.isSafeInteger(revision.timestamp) &&
        revision.timestamp >= 0 &&
        validClock(revision.clock) &&
        (revision.clock[revision.origin] ?? 0) > 0 &&
        (revision.editClock === undefined ||
          (clockWithin(revision.editClock, revision.clock) &&
            (revision.editClock[revision.origin] ?? 0) > 0)) &&
        (revision.rivals?.length ?? 0) <= 8 &&
        hasConcurrentRivals(revision) &&
        (revision.rivals ?? []).every(
          (rival) =>
            rival.origin.length > 0 &&
            rival.origin.length <= 128 &&
            Number.isSafeInteger(rival.timestamp) &&
            rival.timestamp >= 0 &&
            clockWithin(rival.clock, revision.clock) &&
            (rival.clock[rival.origin] ?? 0) > 0 &&
            (JSON.stringify(rival.value)?.length ?? 0) <= 65536,
        ),
    ),
  ),
);

type Candidate = typeof SharedSettingRival.Type;
const candidateId = (edit: Candidate) =>
  JSON.stringify([edit.origin, edit.clock[edit.origin] ?? 0]);
const dominates = (a: Candidate, b: Candidate) => {
  return causallyDominates(a.clock, b.clock);
};
const candidateOrder = (a: Candidate, b: Candidate) =>
  Number(a.home) - Number(b.home) ||
  a.timestamp - b.timestamp ||
  (a.origin < b.origin ? -1 : a.origin > b.origin ? 1 : 0) ||
  (candidateId(a) < candidateId(b) ? -1 : candidateId(a) > candidateId(b) ? 1 : 0);
const candidates = (revision: SharedSettingRevision, value: unknown): ReadonlyArray<Candidate> => [
  {
    origin: revision.origin,
    timestamp: revision.timestamp,
    home: revision.home,
    clock: revision.editClock ?? revision.clock,
    value,
  },
  ...(revision.rivals ?? []),
];

export function mergeSharedSettingRevision(
  incoming: SharedSettingRevision,
  incomingValue: unknown,
  current: SharedSettingRevision | undefined,
  currentValue: unknown,
): { readonly revision: SharedSettingRevision; readonly value: unknown } | null {
  if (current === undefined) return { revision: incoming, value: incomingValue };
  if (
    JSON.stringify(current) === JSON.stringify(incoming) &&
    JSON.stringify(currentValue) === JSON.stringify(incomingValue)
  ) {
    return { revision: current, value: currentValue };
  }
  const edits = new Map<string, Candidate>();
  for (const edit of [
    ...candidates(current, currentValue),
    ...candidates(incoming, incomingValue),
  ]) {
    const id = candidateId(edit);
    const existing = edits.get(id);
    if (existing === undefined || JSON.stringify(edit) > JSON.stringify(existing))
      edits.set(id, edit);
  }
  const all = [...edits.values()];
  const survivors = all.filter(
    (edit) => !all.some((other) => other !== edit && dominates(other, edit)),
  );
  if (survivors.length > 9) return null;
  survivors.sort(candidateOrder);
  const winner = survivors[survivors.length - 1]!;
  const clock: Record<string, number> = {};
  for (const observed of [current.clock, incoming.clock]) {
    for (const [node, count] of Object.entries(observed))
      clock[node] = Math.max(clock[node] ?? 0, count);
  }
  if (Object.keys(clock).length > 64) return null;
  const sortedClock = Object.fromEntries(
    Object.entries(clock).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
  const rivals = survivors.slice(0, -1);
  const revision = {
    origin: winner.origin,
    timestamp: winner.timestamp,
    home: winner.home,
    clock: sortedClock,
    editClock: winner.clock,
    ...(rivals.length > 0 ? { rivals } : {}),
  };
  return { revision, value: winner.value };
}
