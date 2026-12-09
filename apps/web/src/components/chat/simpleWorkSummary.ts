import { msg, part, plural } from "gt-react";

import { m, type MessageResolver } from "../../i18n/messages";

export function buildSimpleWorkSummaryLine(
  input: {
    readonly stepCount: number;
    readonly editedFileCount?: number;
  },
  resolve: MessageResolver = m,
): string {
  const steps = resolve(
    msg`${plural(
      { count: input.stepCount },
      {
        one: part`Took ${{ count: input.stepCount }} step`,
        other: part`Took ${{ count: input.stepCount }} steps`,
      },
    )}`,
  );
  const files =
    (input.editedFileCount ?? 0) === 0
      ? null
      : resolve(
          msg`${plural(
            { count: input.editedFileCount ?? 0 },
            {
              one: part`edited ${{ count: input.editedFileCount ?? 0 }} file`,
              other: part`edited ${{ count: input.editedFileCount ?? 0 }} files`,
            },
          )}`,
        );
  return [steps, files].filter((part) => part !== null).join(" · ");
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
