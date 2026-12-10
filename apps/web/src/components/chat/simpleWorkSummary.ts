import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { msg, part, plural } from "gt-react";

import { m, type MessageResolver } from "../../i18n/messages";

export interface WorkStepLikeEntry {
  readonly itemType?: string | undefined;
  readonly tone?: string | undefined;
  readonly questionAnswer?: unknown;
}

const NON_STEP_ITEM_TYPES: ReadonlySet<string> = new Set([
  "reasoning",
  "notification",
  "system_notice",
  "todo_list",
]);

/** A step is work Tess did; thinking, notices, errors and answered questions are not. */
export function isWorkStepEntry(entry: WorkStepLikeEntry): boolean {
  return (
    !(entry.itemType !== undefined && NON_STEP_ITEM_TYPES.has(entry.itemType)) &&
    entry.tone !== "thinking" &&
    entry.tone !== "error" &&
    entry.questionAnswer === undefined
  );
}

export function countWorkSteps(entries: ReadonlyArray<WorkStepLikeEntry>): number {
  return entries.filter(isWorkStepEntry).length;
}

/** Milliseconds between the first and last entry, when both timestamps parse and time moved forward. */
export function workEntriesDurationMs(
  entries: ReadonlyArray<{ readonly createdAt: string }>,
): number | undefined {
  const first = entries[0];
  const last = entries.at(-1);
  if (!first || !last) return undefined;
  const startedAt = Date.parse(first.createdAt);
  const endedAt = Date.parse(last.createdAt);
  if (!Number.isFinite(startedAt) || !Number.isFinite(endedAt) || endedAt <= startedAt) {
    return undefined;
  }
  return endedAt - startedAt;
}

export function buildSimpleWorkSummaryLine(
  input: {
    readonly stepCount: number;
    readonly editedFileCount?: number;
    /** Still running: say so, and count the steps taken so far. */
    readonly active?: boolean;
    readonly durationMs?: number | null | undefined;
  },
  resolve: MessageResolver = m,
): string {
  const stepCount = Math.max(0, Math.floor(input.stepCount));
  const editedFileCount = Math.max(0, Math.floor(input.editedFileCount ?? 0));
  const durationMs =
    input.durationMs !== null &&
    input.durationMs !== undefined &&
    Number.isFinite(input.durationMs) &&
    input.durationMs > 0
      ? input.durationMs
      : null;

  const head = input.active
    ? resolve(msg`Working`)
    : durationMs !== null
      ? resolve(msg`Worked for ${{ duration: formatDuration(durationMs, resolve) }}`)
      : resolve(msg`Worked`);
  const steps =
    stepCount === 0
      ? null
      : input.active
        ? resolve(
            msg`${plural(
              { count: stepCount },
              {
                one: part`${{ count: stepCount }} step so far`,
                other: part`${{ count: stepCount }} steps so far`,
              },
            )}`,
          )
        : resolve(
            msg`${plural(
              { count: stepCount },
              {
                one: part`${{ count: stepCount }} step`,
                other: part`${{ count: stepCount }} steps`,
              },
            )}`,
          );
  const files =
    editedFileCount === 0
      ? null
      : resolve(
          msg`${plural(
            { count: editedFileCount },
            {
              one: part`edited ${{ count: editedFileCount }} file`,
              other: part`edited ${{ count: editedFileCount }} files`,
            },
          )}`,
        );
  return [head, steps, files].filter((part) => part !== null).join(" · ");
}

/** Keeps simple-mode activity readable: no absolute paths, only the file or folder name. */
export function simpleWorkStepLabel(label: string, resolve: MessageResolver = m): string {
  const withoutPaths = label.replace(/(\s|^)\/(?:[^\s/]+\/)+([^\s/]+)/g, "$1$2");
  const command = withoutPaths.match(/^(Running|Ran|Failed|Declined|Stopped)\b/);
  if (command) {
    if (command[1] === "Running") return resolve(msg`Running a command`);
    if (command[1] === "Failed") return resolve(msg`Failed a command`);
    if (command[1] === "Declined") return resolve(msg`Declined a command`);
    if (command[1] === "Stopped") return resolve(msg`Stopped a command`);
    return resolve(msg`Ran a command`);
  }
  if (
    /\s(?:>|>>|<|\|)\s/.test(withoutPaths) ||
    /^(printf|cat|echo|cd|ls|mkdir|touch|rm|cp|mv|git|npm|pnpm|node|python3?)\b/.test(withoutPaths)
  ) {
    return resolve(msg`Ran a command`);
  }
  if (/^[\w.-]+\.[A-Za-z0-9]+$/.test(withoutPaths)) {
    return resolve(msg`Wrote ${{ fileName: withoutPaths }}`);
  }
  return withoutPaths;
}

export interface SimpleWorkStepGroup {
  readonly key: string;
  readonly label: string;
  readonly count: number;
}

interface MutableSimpleWorkStepGroup {
  key: string;
  label: string;
  count: number;
}

function groupedSimpleWorkStepLabel(
  label: string,
  count: number,
  resolve: MessageResolver,
): string {
  if (count === 1) return label;
  if (label === resolve(msg`Ran a command`)) {
    return resolve(
      msg`${plural(
        { count },
        {
          one: part`Ran ${{ count }} command`,
          other: part`Ran ${{ count }} commands`,
        },
      )}`,
    );
  }
  return resolve(msg`${{ label }} ×${{ count }}`);
}

/** Collapses adjacent repeated low-level actions so simple mode reads as intent, not machinery. */
export function groupSimpleWorkStepLabels(
  labels: ReadonlyArray<string>,
  resolve: MessageResolver = m,
): ReadonlyArray<SimpleWorkStepGroup> {
  const groups: MutableSimpleWorkStepGroup[] = [];
  for (const label of labels) {
    const previous = groups.at(-1);
    if (previous?.label === label) {
      previous.count += 1;
      continue;
    }
    groups.push({ key: `${groups.length}:${label}`, label, count: 1 });
  }
  return groups.map((group) => ({
    key: group.key,
    label: groupedSimpleWorkStepLabel(group.label, group.count, resolve),
    count: group.count,
  }));
}
