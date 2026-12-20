export const NON_INTERACTIVE_GIT_ENV = {
  GCM_INTERACTIVE: "never",
  GIT_NO_LAZY_FETCH: "1",
  GIT_ASKPASS: "",
  GIT_TERMINAL_PROMPT: "0",
  SSH_ASKPASS: "",
  SSH_ASKPASS_REQUIRE: "never",
} as const;

// A missing object in a partial clone can turn even a diff into a chain of fetches.
// Deny transports too, including on older Git versions that ignore GIT_NO_LAZY_FETCH.
export const LOCAL_GIT_ENV = {
  ...NON_INTERACTIVE_GIT_ENV,
  GIT_ALLOW_PROTOCOL: "",
} as const;

// Match only the subcommand, never a branch, path or config value named e.g. "fetch".
// Checkout, pull, push, clone and explicit remote queries keep their caller's transport policy.
const LOCAL_COMMANDS = new Set([
  "add",
  "blame",
  "branch",
  "bundle",
  "cat-file",
  "check-attr",
  "check-ignore",
  "check-ref-format",
  "commit-tree",
  "config",
  "count-objects",
  "describe",
  "diff",
  "diff-files",
  "diff-index",
  "diff-tree",
  "for-each-ref",
  "grep",
  "hash-object",
  "log",
  "ls-files",
  "ls-tree",
  "merge-base",
  "name-rev",
  "pack-objects",
  "read-tree",
  "reflog",
  "repack",
  "rev-list",
  "rev-parse",
  "show",
  "show-ref",
  "status",
  "symbolic-ref",
  "update-index",
  "update-ref",
  "write-tree",
]);
const TAKES_VALUE = new Set([
  "-c",
  "-C",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--config-env",
]);

export function isLocalGitCommand(args: ReadonlyArray<string>): boolean {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (TAKES_VALUE.has(arg)) {
      index++;
      continue;
    }
    if (arg.startsWith("-")) continue;
    const next = args[index + 1];
    if (arg === "worktree") return next === "list";
    if (arg === "remote") {
      return (
        next === undefined || next === "get-url" || (next === "-v" && args.length === index + 2)
      );
    }
    return LOCAL_COMMANDS.has(arg);
  }
  return false;
}
