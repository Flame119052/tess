import {
  isTessFollowsServerSettingKey,
  ServerSettings,
  ServerSettingsError,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { TessActiveHostProxy } from "./activeHostProxy.ts";
import { TessSettingsOutbox } from "./TessSettingsOutbox.ts";

const decodeSettingsResult = Schema.decodeUnknownEffect(Schema.Struct({ result: ServerSettings }));

const activeHostSettingsError = (operation: "read-file" | "write-file", message: string) =>
  new ServerSettingsError({
    settingsPath: "tess-active-host",
    operation,
    cause: new Error(message),
  });

const responseErrorMessage = (body: unknown, fallback: string) => {
  if (typeof body !== "object" || body === null) return fallback;
  const message = Reflect.get(body, "message");
  return typeof message === "string" ? message : fallback;
};

/** Read Tess-owned server settings from her active host; null means this host is active. */
export const readActiveTessSettingsIfInactive = Effect.fn(
  "TessSettingsAccess.readActiveTessSettingsIfInactive",
)(function* () {
  const proxy = yield* TessActiveHostProxy;
  const forwarded = yield* proxy
    .postIfInactive("settingsGet", undefined, { timeoutMs: 2_000 })
    .pipe(Effect.option, Effect.map(Option.getOrNull));
  if (forwarded?.status !== 200) return null;
  return yield* decodeSettingsResult(forwarded.body).pipe(
    Effect.mapBoth({
      onFailure: (error) => activeHostSettingsError("read-file", error.message),
      onSuccess: (decoded) => decoded.result,
    }),
  );
});

export const routeTessSettingsWrite = Effect.fn("TessSettingsAccess.routeTessSettingsWrite")(
  function* (patch: ServerSettingsPatch) {
    const outbox = yield* TessSettingsOutbox;
    if (yield* outbox.enqueueIfUnowned(patch)) return { kind: "queued" } as const;
    const proxy = yield* TessActiveHostProxy;
    const forwarded = yield* proxy
      .postIfInactive("settingsUpdate", patch, { timeoutMs: 4_000 })
      .pipe(Effect.mapError((error) => activeHostSettingsError("write-file", error.message)));
    if (forwarded === null) {
      return { kind: (yield* outbox.enqueueIfUnowned(patch)) ? "queued" : "local" } as const;
    }
    if (
      forwarded.status === 409 &&
      typeof forwarded.body === "object" &&
      forwarded.body !== null &&
      Reflect.get(forwarded.body, "error") === "not_active_host"
    ) {
      yield* outbox.enqueue(patch);
      return { kind: "queued" } as const;
    }
    if (forwarded.status !== 200) {
      return yield* activeHostSettingsError(
        "write-file",
        responseErrorMessage(forwarded.body, "Tess's active host could not save her settings."),
      );
    }
    const settings = yield* decodeSettingsResult(forwarded.body).pipe(
      Effect.mapBoth({
        onFailure: (error) => activeHostSettingsError("write-file", error.message),
        onSuccess: (decoded) => decoded.result,
      }),
    );
    return { kind: "forwarded", settings } as const;
  },
);

export const partitionTessSettingsPatch = (patch: ServerSettingsPatch) => {
  const tessPatch: Record<string, unknown> = {};
  const localPatch: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (isTessFollowsServerSettingKey(key)) tessPatch[key] = value;
    else localPatch[key] = value;
  }
  return {
    tessPatch: tessPatch as Partial<ServerSettingsPatch>,
    localPatch: localPatch as Partial<ServerSettingsPatch>,
    hasTessPatch: Object.keys(tessPatch).length > 0,
  } as const;
};

/** Overlay only Tess-owned keys. Every machine-local setting remains the connected machine's value. */
export const overlayTessSettings = (
  local: ServerSettings,
  active: ServerSettings,
): ServerSettings => {
  const next: Record<string, unknown> = { ...local };
  const source = active as unknown as Record<string, unknown>;
  for (const [key] of Object.entries(local)) {
    if (!isTessFollowsServerSettingKey(key)) continue;
    if (source[key] === undefined) delete next[key];
    else next[key] = source[key];
  }
  return next as ServerSettings;
};
