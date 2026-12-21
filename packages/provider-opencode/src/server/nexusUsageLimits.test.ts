import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { readNexusUsageLimits } from "./nexusUsageLimits.ts";

it.effect(
  "attributes a fresh Nexus standing to one account and retains explicit exhaustion without a cache",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped();
      const cache = path.join(dir, "abcdef012345", "statusline-refresh");
      yield* fs.makeDirectory(cache, { recursive: true });
      const file = path.join(cache, "credit-standing-0000000000000000.json");
      const record = { status: "ok", monthlyUsedPercent: 42, sessionUsedPercent: null };
      yield* fs.writeFileString(file, JSON.stringify(record));
      expect((yield* readNexusUsageLimits(dir, undefined)).windows).toMatchObject([
        { kind: "monthly", usedPercent: 42 },
      ]);
      yield* fs.writeFileString(file, JSON.stringify({ ...record, sessionUsedPercent: 99.6 }));
      expect((yield* readNexusUsageLimits(dir, "monthly")).windows).toMatchObject([
        { kind: "session", usedPercent: 99.6 },
        { kind: "monthly", usedPercent: 100 },
      ]);
      yield* fs.writeFileString(
        path.join(cache, "credit-standing-1111111111111111.json"),
        JSON.stringify(record),
      );
      expect((yield* readNexusUsageLimits(dir, undefined)).unavailable?.reason).toBe("probeFailed");
      expect((yield* readNexusUsageLimits(undefined, "session")).windows).toMatchObject([
        { kind: "session", usedPercent: 100 },
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
