import {
  ProviderDriverKind,
  TextGenerationError,
  type ServerProviderUsageLimits,
} from "@t3tools/contracts";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";

import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  isCommandMissingCause,
  providerProbeEnvironment,
  spawnAndCollect,
} from "@t3tools/provider-core/server/snapshotProbe";
import { readNexusUsageLimits } from "./nexusUsageLimits.ts";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import {
  NEXUS_CATALOG_SCOPE,
  NEXUS_OPENCODE_PROVIDER_ID,
  isCatalogModelInScope,
  isModelSlugInScope,
  scopeCatalogDraft,
  type CatalogScopedDraft,
  type CatalogScope,
} from "./catalogScope.ts";

/**
 * Nexus via `nexus opencode`: every model listed under the `nexus-fireworks`
 * OpenCode provider, nested `accounts/...` IDs included and unchanged. A
 * matching provider ID proves nothing about the account, so sends also
 * require a current status verdict.
 */
export const isNexusModelSlug = (model: string | null | undefined): boolean =>
  isModelSlugInScope(NEXUS_CATALOG_SCOPE, model);

export const isNexusCatalogModel = (model: {
  readonly providerID: string;
  readonly id: string;
}): boolean => isCatalogModelInScope(NEXUS_CATALOG_SCOPE, model);

/** Why a send was refused. Fixed reasons only; CLI output never crosses into messages. */
export const NexusRouteBlockReason = Schema.Literals([
  "cli-missing",
  "status-unreadable",
  "signed-out",
  "key-not-stored",
  "key-expiry-unknown",
  "key-expired",
  "harness-not-enabled",
  "harness-key-stale",
  "residency-unsupported",
  "plan-exhausted",
]);
export type NexusRouteBlockReason = typeof NexusRouteBlockReason.Type;

export type NexusRouteVerdict = (
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: NexusRouteBlockReason }
) & { readonly usageLimits?: ServerProviderUsageLimits };

const blocked = (reason: NexusRouteBlockReason): NexusRouteVerdict => ({ ok: false, reason });

export const nexusRouteBlockDetail = (reason: NexusRouteBlockReason): string => {
  switch (reason) {
    case "cli-missing":
      return "Nexus models run only through an active Nexus sign-in, but the Nexus CLI was not found on this machine, so nothing was sent. Install the Nexus CLI on this machine, sign in, run `nexus opencode`, then retry.";
    case "status-unreadable":
      return "Nexus models run only through an active Nexus sign-in, but Nexus status could not be verified on this machine, so nothing was sent. Retry, or check `nexus status` in a terminal on this machine.";
    case "signed-out":
      return "Nexus models run only through an active Nexus sign-in, but this machine is not signed in to Nexus, so nothing was sent. Sign in on this machine, run `nexus opencode`, then retry.";
    case "key-not-stored":
      return "Nexus models run only through an active Nexus sign-in, but the active Nexus key on this machine is not the stored browser sign-in key, so nothing was sent. Sign in to Nexus on this machine, run `nexus opencode`, then retry.";
    case "key-expiry-unknown":
      return "Nexus models run only through an active Nexus sign-in, but this machine's Nexus key expiry could not be verified, so nothing was sent. Sign in to Nexus again on this machine, then retry.";
    case "key-expired":
      return "Nexus models run only through an active Nexus sign-in, but this machine's Nexus key has expired, so nothing was sent. Sign in to Nexus again on this machine, then retry.";
    case "harness-not-enabled":
      return "Nexus models run only through an active Nexus sign-in, but OpenCode is not enabled for Nexus on this machine, so nothing was sent. Run `nexus opencode` on this machine, then retry.";
    case "harness-key-stale":
      return "Nexus models run only through an active Nexus sign-in, but OpenCode's Nexus key on this machine is out of date, so nothing was sent. Run `nexus opencode` on this machine, then retry.";
    case "residency-unsupported":
      return "Nexus models are not available for this account's residency on this machine, so nothing was sent.";
    case "plan-exhausted":
      return "Nexus models on this machine use included Nexus usage only, and this account's included Nexus usage is exhausted, so nothing was sent. Wait for the usage window to reset or change plan in your Nexus account.";
  }
};

/** Loose capture of `nexus status --json`: only these fields are read, everything else is dropped at decode. */
export const NexusStatusCapture = Schema.Struct({
  auth: Schema.Struct({
    signedIn: Schema.NullOr(Schema.Boolean),
  }),
  activeKeySource: Schema.optional(Schema.NullOr(Schema.String)),
  keyExpiresAt: Schema.optional(Schema.NullOr(Schema.String)),
  perHarness: Schema.optional(Schema.Array(Schema.Unknown)),
  unsupportedResidency: Schema.optional(Schema.Unknown),
  creditStanding: Schema.optional(Schema.Unknown),
});
export type NexusStatusCapture = typeof NexusStatusCapture.Type;

const decodeNexusStatusCapture = Schema.decodeUnknownOption(
  Schema.fromJsonString(NexusStatusCapture),
);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const hasUnsupportedResidency = (value: unknown): boolean =>
  value === true ||
  (typeof value === "string" && value.trim().length > 0) ||
  (Array.isArray(value) && value.length > 0) ||
  (isRecord(value) && Object.keys(value).length > 0);

/** A present creditStanding always blocks: valid shape means exhausted, anything else is unverifiable. */
const creditStandingBlock = (value: unknown): NexusRouteBlockReason | undefined => {
  if (value === undefined || value === null) return undefined;
  if (
    isRecord(value) &&
    (value.status === "available" || value.status === "depleted") &&
    (value.limit === "monthly" || value.limit === "session")
  ) {
    return "plan-exhausted";
  }
  return "status-unreadable";
};

/** Pure verdict over a captured status. A present creditStanding means included usage is gone; its absence proves nothing. */
export function evaluateNexusRoute(capture: NexusStatusCapture, nowMs: number): NexusRouteVerdict {
  if (capture.auth.signedIn !== true) return blocked("signed-out");
  if (capture.activeKeySource !== "stored") return blocked("key-not-stored");
  const expiresAt = capture.keyExpiresAt?.trim();
  if (
    expiresAt === undefined ||
    expiresAt.length === 0 ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(expiresAt) ||
    !Number.isFinite(Date.parse(expiresAt))
  ) {
    return blocked("key-expiry-unknown");
  }
  if (Date.parse(expiresAt) <= nowMs) return blocked("key-expired");
  const harness = (capture.perHarness ?? []).find(
    (entry): entry is Record<string, unknown> => isRecord(entry) && entry.id === "opencode",
  );
  if (harness === undefined || harness.enabled !== true) return blocked("harness-not-enabled");
  if (harness.keyCurrent !== true) return blocked("harness-key-stale");
  if (harness.residencyCurrent === false || hasUnsupportedResidency(capture.unsupportedResidency)) {
    return blocked("residency-unsupported");
  }
  const creditBlock = creditStandingBlock(capture.creditStanding);
  if (creditBlock !== undefined) return blocked(creditBlock);
  return { ok: true };
}

/** Ambient API credentials must not stand in for the stored Nexus sign-in during the probe. */
export function nexusProbeEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(providerProbeEnvironment(environment)).filter(([name]) => {
      const upper = name.toUpperCase();
      return !upper.endsWith("_API_KEY") && !upper.endsWith("_APIKEY");
    }),
  );
}

const NEXUS_STATUS_TIMEOUT_MS = 15_000;
const NEXUS_STATUS_MAX_STDOUT_BYTES = 64 * 1024;

/**
 * Bounded `nexus status --json` (never `--verbose`) in the instance environment
 * stripped of ambient API credentials. Only the verdict and usage windows
 * cross the probe boundary.
 */
export const probeNexusRoute = Effect.fn("Nexus.probeRoute")(function* (
  environment: NodeJS.ProcessEnv,
  readUsage = false,
) {
  const probeEnvironment = nexusProbeEnvironment(environment);
  const cache =
    readUsage && probeEnvironment.NEXUS_CREDIT_STATUS !== "0"
      ? yield* (yield* FileSystem.FileSystem)
          .makeTempDirectoryScoped({ prefix: "tess-nexus-" })
          .pipe(Effect.orElseSucceed(() => undefined))
      : undefined;
  if (cache !== undefined) probeEnvironment.NEXUS_CACHE_DIR = cache;
  const spawnCommand = yield* resolveSpawnCommand("nexus", ["status", "--json"], {
    env: probeEnvironment,
  }).pipe(Effect.option);
  if (Option.isNone(spawnCommand)) return blocked("cli-missing");
  const result = yield* spawnAndCollect(
    "nexus",
    ChildProcess.make(spawnCommand.value.command, spawnCommand.value.args, {
      env: probeEnvironment,
      extendEnv: false,
      shell: spawnCommand.value.shell,
    }),
    { maxStdoutBytes: NEXUS_STATUS_MAX_STDOUT_BYTES },
  ).pipe(Effect.timeoutOption(`${NEXUS_STATUS_TIMEOUT_MS} millis`), Effect.result);
  if (result._tag === "Failure") {
    return blocked(isCommandMissingCause(result.failure) ? "cli-missing" : "status-unreadable");
  }
  if (Option.isNone(result.success) || result.success.value.code !== 0) {
    return blocked("status-unreadable");
  }
  const capture = Option.getOrUndefined(decodeNexusStatusCapture(result.success.value.stdout));
  if (capture === undefined) return blocked("status-unreadable");
  const nowMs = yield* Clock.currentTimeMillis;
  const verdict = evaluateNexusRoute(capture, nowMs);
  if (!readUsage || (!verdict.ok && verdict.reason !== "plan-exhausted")) return verdict;
  const standing = capture.creditStanding;
  const exhausted =
    !verdict.ok &&
    isRecord(standing) &&
    (standing.limit === "monthly" || standing.limit === "session")
      ? standing.limit
      : undefined;
  const usageLimits = yield* readNexusUsageLimits(cache, exhausted);
  if (usageLimits.windows.some((window) => window.usedPercent >= 100)) {
    return { ...blocked("plan-exhausted"), usageLimits };
  }
  return { ...verdict, usageLimits };
}, Effect.scoped);

/**
 * Scopes a snapshot to Nexus models. Listed Nexus models stay listed even
 * when the route verdict blocks spending; a ready snapshot then warns why
 * sends will be refused, and the send guards below enforce the verdict.
 */
export function filterNexusSnapshot<D extends CatalogScopedDraft>(
  draft: D,
  verdict: NexusRouteVerdict,
): D {
  const scoped = scopeCatalogDraft(NEXUS_CATALOG_SCOPE, draft);
  return verdict.ok || draft.status !== "ready"
    ? scoped
    : { ...scoped, status: "warning" as const, message: nexusRouteBlockDetail(verdict.reason) };
}

const slugRefusalDetail = (scope: CatalogScope) =>
  scope.key !== "nexus"
    ? "This model belongs to another provider. Choose a model listed for this provider."
    : `Nexus only runs models under its ${NEXUS_OPENCODE_PROVIDER_ID} OpenCode provider; that selection is not a Nexus model, so nothing was sent. Sign in to Nexus on this machine, run \`nexus opencode\`, then retry.`;

const protocolError = (
  driver: ProviderDriverKind,
  reason: NexusRouteBlockReason,
): ProviderAdapter.ProviderAdapterProtocolError =>
  new ProviderAdapter.ProviderAdapterProtocolError({
    driver,
    detail: nexusRouteBlockDetail(reason),
  });

const slugProtocolError = (
  scope: CatalogScope,
  driver: ProviderDriverKind,
): ProviderAdapter.ProviderAdapterProtocolError =>
  new ProviderAdapter.ProviderAdapterProtocolError({ driver, detail: slugRefusalDetail(scope) });

export function guardScopedTextGeneration(
  inner: ProviderTextGeneration,
  checkRoute: Effect.Effect<NexusRouteVerdict>,
  scope: CatalogScope = NEXUS_CATALOG_SCOPE,
): ProviderTextGeneration {
  const guard = <A>(
    operation: string,
    model: string,
    effect: () => Effect.Effect<A, TextGenerationError>,
  ): Effect.Effect<A, TextGenerationError> =>
    isModelSlugInScope(scope, model)
      ? checkRoute.pipe(
          Effect.flatMap((verdict) =>
            verdict.ok
              ? effect()
              : Effect.fail(
                  new TextGenerationError({
                    operation,
                    detail: nexusRouteBlockDetail(verdict.reason),
                  }),
                ),
          ),
        )
      : Effect.fail(new TextGenerationError({ operation, detail: slugRefusalDetail(scope) }));
  return {
    generateCommitMessage: (input) =>
      guard("generateCommitMessage", input.modelSelection.model, () =>
        inner.generateCommitMessage(input),
      ),
    generatePrContent: (input) =>
      guard("generatePrContent", input.modelSelection.model, () => inner.generatePrContent(input)),
    generateBranchName: (input) =>
      guard("generateBranchName", input.modelSelection.model, () =>
        inner.generateBranchName(input),
      ),
    generateThreadTitle: (input) =>
      guard("generateThreadTitle", input.modelSelection.model, () =>
        inner.generateThreadTitle(input),
      ),
    generateReviewGuide: (input) =>
      guard("generateReviewGuide", input.modelSelection.model, () =>
        inner.generateReviewGuide(input),
      ),
    generateTranscriptionPostProcessing: (input) =>
      guard("generateTranscriptionPostProcessing", input.modelSelection.model, () =>
        inner.generateTranscriptionPostProcessing(input),
      ),
  };
}

export function guardScopedSession(
  driver: ProviderDriverKind,
  session: ProviderAdapter.ProviderAdapterV2SessionRuntime,
  checkRoute: Effect.Effect<NexusRouteVerdict>,
  scope: CatalogScope = NEXUS_CATALOG_SCOPE,
): ProviderAdapter.ProviderAdapterV2SessionRuntime {
  const send = <A, E, R>(
    model: string | undefined,
    effect: () => Effect.Effect<A, E, R>,
  ): Effect.Effect<A, ProviderAdapter.ProviderAdapterV2Error | E, R> =>
    model !== undefined && !isModelSlugInScope(scope, model)
      ? Effect.fail(slugProtocolError(scope, driver))
      : checkRoute.pipe(
          Effect.flatMap(
            (verdict): Effect.Effect<A, ProviderAdapter.ProviderAdapterV2Error | E, R> =>
              verdict.ok ? effect() : Effect.fail(protocolError(driver, verdict.reason)),
          ),
        );
  return {
    ...session,
    startTurn: (input) => send(input.modelSelection.model, () => session.startTurn(input)),
    ...(session.resumeTurn === undefined
      ? {}
      : {
          resumeTurn: (input: Parameters<NonNullable<typeof session.resumeTurn>>[0]) =>
            send(input.modelSelection.model, () => session.resumeTurn!(input)),
        }),
    ...(session.compactThread === undefined
      ? {}
      : {
          compactThread: (input: Parameters<NonNullable<typeof session.compactThread>>[0]) =>
            send(input.modelSelection.model, () => session.compactThread!(input)),
        }),
    ...(session.prepareCompaction === undefined
      ? {}
      : {
          prepareCompaction: (
            input: Parameters<NonNullable<typeof session.prepareCompaction>>[0],
          ) => send(input.modelSelection.model, () => session.prepareCompaction!(input)),
        }),
    ...(session.applyModelSelection === undefined
      ? {}
      : {
          applyModelSelection: (
            input: Parameters<NonNullable<typeof session.applyModelSelection>>[0],
          ) => send(input.modelSelection.model, () => session.applyModelSelection!(input)),
        }),
    ...(session.forkThread === undefined
      ? {}
      : {
          forkThread: (input: Parameters<NonNullable<typeof session.forkThread>>[0]) =>
            send(input.modelSelection?.model, () => session.forkThread!(input)),
        }),
    steerTurn: (input) => send(input.modelSelection?.model, () => session.steerTurn(input)),
  };
}

export function guardScopedAdapter(
  driver: ProviderDriverKind,
  adapter: ProviderAdapter.ProviderAdapterV2["Service"],
  checkRoute: Effect.Effect<NexusRouteVerdict>,
  scope: CatalogScope = NEXUS_CATALOG_SCOPE,
): ProviderAdapter.ProviderAdapterV2["Service"] {
  return {
    ...adapter,
    openSession: (input) =>
      isModelSlugInScope(scope, input.modelSelection.model)
        ? checkRoute.pipe(
            Effect.flatMap((verdict) =>
              verdict.ok
                ? adapter
                    .openSession(input)
                    .pipe(
                      Effect.map((session) =>
                        guardScopedSession(driver, session, checkRoute, scope),
                      ),
                    )
                : Effect.fail(protocolError(driver, verdict.reason)),
            ),
          )
        : Effect.fail(slugProtocolError(scope, driver)),
  };
}
