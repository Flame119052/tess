import type { ServerProviderUsageWindow } from "@t3tools/contracts";
import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

const decodeStanding = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      status: Schema.Literal("ok"),
      monthlyUsedPercent: Schema.optional(Schema.Unknown),
      sessionUsedPercent: Schema.optional(Schema.Unknown),
    }),
  ),
);

// Nexus 0.12 writes sanitized percentages only in the status probe's scoped
// cache. Read a single fresh result, never scan another account's home.
const readStanding = Effect.fnUntraced(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const scopes = (yield* fs.readDirectory(directory)).filter((name) => /^[0-9a-f]{12}$/.test(name));
  if (scopes.length !== 1 || !scopes[0]) return;
  const root = path.join(directory, scopes[0], "statusline-refresh");
  const files = (yield* fs.readDirectory(root)).filter((name) =>
    /^credit-standing-[0-9a-f]{16}\.json$/.test(name),
  );
  if (files.length !== 1 || !files[0]) return;
  const file = path.join(root, files[0]);
  const info = yield* fs.stat(file);
  if (
    info.type !== "File" ||
    info.size > 65536 ||
    (yield* fs.realPath(file)) !==
      path.join(yield* fs.realPath(directory), scopes[0], "statusline-refresh", files[0])
  )
    return;
  return yield* decodeStanding(yield* fs.readFileString(file));
});

export const readNexusUsageLimits = Effect.fn("Nexus.readUsageLimits")(function* (
  directory: string | undefined,
  exhausted: "monthly" | "session" | undefined,
) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const standing = directory
    ? yield* readStanding(directory).pipe(Effect.orElseSucceed(() => undefined))
    : undefined;
  const windows: ServerProviderUsageWindow[] = [];
  for (const kind of ["session", "monthly"] as const) {
    const amount = kind === "session" ? standing?.sessionUsedPercent : standing?.monthlyUsedPercent;
    const percent = exhausted === kind ? 100 : amount;
    if (typeof percent !== "number" || !Number.isFinite(percent) || percent < 0) continue;
    windows.push({
      id: `nexus-${kind}`,
      kind,
      label: kind === "session" ? "Session limit" : "Monthly limit",
      usedPercent: clampPercent(percent),
    });
  }
  return windows.length > 0
    ? makeUsageLimits({ checkedAt, windows })
    : makeUnavailableUsageLimits({
        checkedAt,
        reason: "probeFailed",
        message: "Nexus did not report plan usage. Check your Nexus billing settings.",
      });
});
