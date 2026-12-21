import {
  type NexusMachineOpencodeRouting,
  type NexusMachineReason,
  type NexusMachineSignInFlow,
  type NexusMachineSignInStartResult,
  type NexusMachineStatus,
} from "@t3tools/contracts";
import { evaluateNexusRoute, NexusStatusCapture } from "@t3tools/provider-opencode/server";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Stream from "effect/Stream";

import {
  isCommandMissingCause,
  providerProbeEnvironment,
  spawnAndCollect,
} from "@t3tools/provider-core/server/snapshotProbe";

/** Per-machine Nexus sign-in via the local CLI; the key never leaves this machine's own key store.
 * Only minimal documented status fields cross; sign-in does not prove an active Pro plan. */
const NEXUS_INSTALL_COMMAND = "curl -fsSL https://nexus.fireworks.ai/install.sh | bash";
const NEXUS_SIGN_IN_COMMAND = "nexus login";
const NEXUS_PASTE_CODE_COMMAND = "nexus login --paste-code";
const STATUS_TIMEOUT_MS = 15_000;
const LOGIN_FIRST_EVENT_MS = 3_000;
const LOGIN_FLOW_TIMEOUT_MS = 5 * 60_000;
const MAX_LOGIN_BUFFER_CHARS = 64 * 1024;
const FAILED_MESSAGE =
  "Sign-in didn't finish. Start again, or run `nexus login` in a terminal on this machine.";
const NO_BROWSER_MESSAGE =
  "No browser could be opened on this machine. Run `nexus login --paste-code` in a terminal on this machine and enter the code there.";

const REASONS: ReadonlyArray<string> = [
  "no-key",
  "rejected",
  "unreachable",
  "key-store-undecryptable",
];

/** The only `nexus status --json` fields Tess reads. Everything else is dropped at decode. */
const NexusStatusJson = Schema.fromJsonString(
  Schema.Struct({
    auth: Schema.Struct({
      signedIn: Schema.NullOr(Schema.Boolean),
      reason: Schema.String,
    }),
    activeKeySource: Schema.optional(Schema.Unknown),
    keyExpiresAt: Schema.optional(Schema.NullOr(Schema.String)),
    backendLabel: Schema.optional(Schema.String),
    perHarness: Schema.optional(Schema.Unknown),
    unsupportedResidency: Schema.optional(Schema.Unknown),
    creditStanding: Schema.optional(Schema.Unknown),
    environment: Schema.Struct({
      cliVersion: Schema.String,
    }),
  }),
);
const decodeNexusStatusJson = Schema.decodeUnknownOption(NexusStatusJson);

type NexusStatusSnapshot = typeof NexusStatusJson.Type;

const nonEmpty = (value: string | undefined | null): string | undefined => {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
};

/** Only the official Nexus origin may be shown as the sign-in destination. */
const nexusAuthorizationUrl = (value: string | undefined): string | undefined => {
  const url = nonEmpty(value);
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && parsed.hostname === "nexus.fireworks.ai"
      ? parsed.href
      : undefined;
  } catch {
    return undefined;
  }
};

const nexusGuidance = (state: NexusMachineStatus["state"], reason?: NexusMachineReason) => {
  switch (state) {
    case "not-installed":
      return {
        installCommand: NEXUS_INSTALL_COMMAND,
        message: "Nexus CLI is not installed on this machine.",
      };
    case "signed-out":
      return {
        signInCommand: NEXUS_SIGN_IN_COMMAND,
        pasteCodeCommand: NEXUS_PASTE_CODE_COMMAND,
        message:
          reason === "key-store-undecryptable"
            ? "This machine's stored Nexus key can't be read. Sign in again on this machine."
            : reason === "rejected"
              ? "This machine's Nexus sign-in was refused or has expired. Sign in again on this machine."
              : "Not signed in to Nexus on this machine.",
      };
    case "unverified":
      return {
        signInCommand: NEXUS_SIGN_IN_COMMAND,
        message: "A Nexus key is stored on this machine, but it couldn't be verified just now.",
      };
    case "error":
      return {
        signInCommand: NEXUS_SIGN_IN_COMMAND,
        pasteCodeCommand: NEXUS_PASTE_CODE_COMMAND,
        message:
          "Nexus status couldn't be read on this machine. Try again, or sign in in a terminal.",
      };
    case "signed-in":
      return {
        message: "Signed in on this machine. This alone does not prove an active Pro plan.",
      };
  }
};

const decodeRoute = Schema.decodeUnknownOption(NexusStatusCapture);
const opencodeRoutingFromSnapshot = (
  snapshot: NexusStatusSnapshot,
  checkedAt: string,
): NexusMachineOpencodeRouting => {
  const capture = decodeRoute(snapshot);
  if (Option.isNone(capture) || !capture.value.perHarness) return "unknown";
  const verdict = evaluateNexusRoute(capture.value, Date.parse(checkedAt));
  if (verdict.ok) return "current";
  switch (verdict.reason) {
    case "harness-not-enabled":
      return "missing-or-disabled";
    case "harness-key-stale":
      return "stale-key";
    case "residency-unsupported":
      return "unsupported-residency";
    case "plan-exhausted":
      return "exhausted";
    default:
      return "unknown";
  }
};

const statusFromSnapshot = (
  snapshot: NexusStatusSnapshot,
  checkedAt: string,
): NexusMachineStatus => {
  const reason = REASONS.includes(snapshot.auth.reason)
    ? (snapshot.auth.reason as NexusMachineReason)
    : undefined;
  const signedInState =
    snapshot.auth.signedIn === true
      ? "signed-in"
      : snapshot.auth.signedIn === false
        ? "signed-out"
        : "unverified";
  const expiresAt = nonEmpty(snapshot.keyExpiresAt);
  const validExpiresAt =
    expiresAt &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(expiresAt) &&
    Number.isFinite(Date.parse(expiresAt))
      ? expiresAt
      : undefined;
  // An already-expired key is not a sign-in, whatever the CLI auth flag said.
  const expired =
    validExpiresAt !== undefined && Date.parse(validExpiresAt) <= Date.parse(checkedAt);
  const state = signedInState === "signed-in" && expired ? "signed-out" : signedInState;
  const effectiveReason =
    state === "signed-out" && signedInState === "signed-in" ? (reason ?? "rejected") : reason;
  const cliVersion = nonEmpty(snapshot.environment.cliVersion);
  const backendLabel = nonEmpty(snapshot.backendLabel);
  return {
    state,
    ...(effectiveReason ? { reason: effectiveReason } : {}),
    ...(cliVersion ? { cliVersion } : {}),
    ...(validExpiresAt ? { keyExpiresAt: validExpiresAt } : {}),
    ...(backendLabel ? { backendLabel } : {}),
    opencodeRouting: opencodeRoutingFromSnapshot(snapshot, checkedAt),
    checkedAt,
    ...nexusGuidance(state, effectiveReason),
  };
};

/** Removes the sign-in page URL for callers without providers-manage permission. */
export const stripNexusAuthorizationUrl = (status: NexusMachineStatus): NexusMachineStatus =>
  status.signIn?.authorizationUrl
    ? {
        ...status,
        signIn: {
          phase: status.signIn.phase,
          ...(status.signIn.message ? { message: status.signIn.message } : {}),
        },
      }
    : status;

/** NDJSON events from `nexus login --browser --json`; only the fields below are read. */
const NexusLoginEvent = Schema.fromJsonString(
  Schema.Struct({
    type: Schema.String,
    url: Schema.optional(Schema.String),
    ok: Schema.optional(Schema.Boolean),
    error: Schema.optional(Schema.Struct({ code: Schema.String })),
  }),
);
const decodeNexusLoginEvent = Schema.decodeUnknownOption(NexusLoginEvent);

interface ActiveLogin {
  readonly generation: number;
  /** Set once the login child exists; empty while the reserve/probe/spawn is still in flight. */
  kill: Effect.Effect<void> | undefined;
  /** Set once the starter is waiting for the first login event, so cancel can wake it. */
  firstEvent: Deferred.Deferred<void> | undefined;
}

export interface NexusMachineShape {
  readonly status: Effect.Effect<NexusMachineStatus>;
  readonly startSignIn: Effect.Effect<NexusMachineSignInStartResult>;
  readonly cancelSignIn: Effect.Effect<NexusMachineStatus>;
}

export class NexusMachine extends Context.Service<NexusMachine, NexusMachineShape>()(
  "t3/provider/NexusMachineService/NexusMachine",
) {}

export const make = Effect.fn("NexusMachine.make")(function* () {
  const scope = yield* Scope.Scope;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  let flow: NexusMachineSignInFlow | undefined;
  let active: ActiveLogin | undefined;
  // Bumped on reserve and cancel; only the current generation may spawn, mutate flow, or dispose.
  let generation = 0;
  const isCurrent = (gen: number): boolean => gen === generation;
  const releaseIfOwned = (gen: number): void => {
    if (active?.generation === gen) {
      active = undefined;
      flow = undefined;
    }
  };

  const flowSnapshot = (): NexusMachineSignInFlow | undefined =>
    flow === undefined
      ? undefined
      : {
          phase: flow.phase,
          ...(flow.phase === "waiting" && flow.authorizationUrl
            ? { authorizationUrl: flow.authorizationUrl }
            : {}),
          ...(flow.message ? { message: flow.message } : {}),
        };

  const withFlow = (status: NexusMachineStatus): NexusMachineStatus => {
    const current = flowSnapshot();
    return current ? { ...status, signIn: current } : status;
  };

  const probe = Effect.fn("NexusMachine.probe")(function* (): Effect.fn.Return<
    NexusMachineStatus,
    never,
    never
  > {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const environment = providerProbeEnvironment(process.env);
    const spawnCommand = yield* resolveSpawnCommand("nexus", ["status", "--json"], {
      env: environment,
    }).pipe(Effect.option);
    if (Option.isNone(spawnCommand)) {
      return { state: "error", checkedAt, ...nexusGuidance("error") };
    }
    const result = yield* spawnAndCollect(
      "nexus",
      ChildProcess.make(spawnCommand.value.command, spawnCommand.value.args, {
        env: environment,
        shell: spawnCommand.value.shell,
      }),
    ).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.timeoutOption(`${STATUS_TIMEOUT_MS} millis`),
      Effect.result,
    );
    if (result._tag === "Failure") {
      const state = isCommandMissingCause(result.failure) ? "not-installed" : "error";
      return { state, checkedAt, ...nexusGuidance(state) };
    }
    if (Option.isNone(result.success)) {
      return { state: "error", checkedAt, ...nexusGuidance("error") };
    }
    const snapshot = Option.getOrUndefined(decodeNexusStatusJson(result.success.value.stdout));
    return snapshot
      ? statusFromSnapshot(snapshot, checkedAt)
      : { state: "error", checkedAt, ...nexusGuidance("error") };
  });

  const status = Effect.fn("NexusMachine.status")(function* () {
    const fresh = yield* probe();
    // A terminal flow from an earlier login must not contradict a fresh
    // authoritative probe (for example an external sign-in or sign-out).
    if (flow?.phase === "succeeded" && fresh.state === "signed-out") flow = undefined;
    else if (flow?.phase === "failed" && fresh.state === "signed-in") flow = undefined;
    return withFlow(fresh);
  });
  const startSignIn = Effect.fn("NexusMachine.startSignIn")(function* () {
    // Reserve synchronously, before any yield, so overlapping starts cannot
    // both pass the guard and spawn competing logins.
    if (active) {
      return { outcome: "waiting" as const, status: withFlow(yield* probe()) };
    }
    const gen = ++generation;
    const reservation: ActiveLogin = { generation: gen, kill: undefined, firstEvent: undefined };
    active = reservation;
    flow = { phase: "waiting" };
    const before = yield* probe();
    if (!isCurrent(gen)) {
      // Cancelled (or superseded) while probing: never spawn, never touch flow/active.
      return { outcome: "guidance" as const, status: before };
    }
    if (before.state === "signed-in") {
      releaseIfOwned(gen);
      return { outcome: "signed-in" as const, status: before };
    }
    if (before.state === "not-installed" || before.state === "error") {
      releaseIfOwned(gen);
      return { outcome: "guidance" as const, status: before };
    }
    const firstEvent = yield* Deferred.make<void>();
    reservation.firstEvent = firstEvent;
    yield* Effect.gen(function* () {
      const environment = { ...process.env };
      const spawnCommand = yield* resolveSpawnCommand("nexus", ["login", "--browser", "--json"], {
        env: environment,
      });
      if (!isCurrent(gen)) return;
      const child = yield* spawner.spawn(
        ChildProcess.make(spawnCommand.command, spawnCommand.args, {
          env: environment,
          shell: spawnCommand.shell,
          forceKillAfter: "1 second",
        }),
      );
      reservation.kill = child.kill().pipe(Effect.ignore);
      const currentKill = reservation.kill;
      if (!isCurrent(gen)) {
        // Cancelled while spawning: the late child is killed, never streamed.
        yield* currentKill;
        return;
      }
      const decoder = new TextDecoder();
      let rest = "";
      const handleLine = Effect.fn("NexusMachine.handleLoginLine")(function* (line: string) {
        if (!isCurrent(gen)) return;
        const event = Option.getOrUndefined(decodeNexusLoginEvent(line));
        if (!event) return;
        if (event.type === "authorize_url") {
          if (nonEmpty(event.url)) {
            const url = nexusAuthorizationUrl(event.url);
            if (!url) {
              // Never surface a sign-in page outside the official Nexus origin.
              flow = { phase: "failed", message: FAILED_MESSAGE };
              yield* Deferred.succeed(firstEvent, undefined).pipe(Effect.ignore);
              yield* currentKill;
              return;
            }
            // Held in memory for providers-manage callers only; never logged or persisted.
            flow = { phase: "waiting", authorizationUrl: url };
            yield* Deferred.succeed(firstEvent, undefined).pipe(Effect.ignore);
          }
          return;
        }
        if (event.type !== "result") return;
        if (event.ok === true) {
          flow = { phase: "succeeded" };
          yield* Deferred.succeed(firstEvent, undefined).pipe(Effect.ignore);
          yield* currentKill;
          return;
        }
        // The CLI's error text may carry the sign-in URL, so only fixed text crosses.
        flow = {
          phase: "failed",
          message: event.error?.code === "no_browser" ? NO_BROWSER_MESSAGE : FAILED_MESSAGE,
        };
        yield* Deferred.succeed(firstEvent, undefined).pipe(Effect.ignore);
        yield* currentKill;
      });
      yield* child.stdout.pipe(
        Stream.runForEach((chunk) =>
          Effect.gen(function* () {
            if (!isCurrent(gen)) return;
            rest += decoder.decode(chunk, { stream: true });
            if (rest.length > MAX_LOGIN_BUFFER_CHARS) {
              flow = { phase: "failed", message: FAILED_MESSAGE };
              yield* Deferred.succeed(firstEvent, undefined).pipe(Effect.ignore);
              yield* currentKill;
              return;
            }
            const lines = rest.split("\n");
            rest = lines.pop() ?? "";
            for (const line of lines) {
              if (line.trim().length > 0) yield* handleLine(line);
            }
          }),
        ),
        Effect.ensuring(
          Effect.gen(function* () {
            if (!isCurrent(gen)) return;
            rest += decoder.decode();
            if (rest.trim().length > 0) yield* handleLine(rest);
            if (isCurrent(gen) && flow?.phase === "waiting") {
              flow = { phase: "failed", message: FAILED_MESSAGE };
              yield* Deferred.succeed(firstEvent, undefined).pipe(Effect.ignore);
            }
            if (active?.generation === gen) active = undefined;
          }),
        ),
        // A browser approval has a bounded wait; the ensuring block records the failure.
        Effect.timeout(`${LOGIN_FLOW_TIMEOUT_MS} millis`),
        Effect.ignore,
      );
    }).pipe(
      Effect.scoped,
      // A spawn or resolve failure before streaming starts must not strand the flow in "waiting".
      Effect.onError(() =>
        Effect.gen(function* () {
          if (!isCurrent(gen)) return;
          if (flow?.phase === "waiting") {
            flow = { phase: "failed", message: FAILED_MESSAGE };
            yield* Deferred.succeed(firstEvent, undefined).pipe(Effect.ignore);
          }
          if (active?.generation === gen) active = undefined;
        }),
      ),
      Effect.forkIn(scope),
    );
    yield* Deferred.await(firstEvent).pipe(
      Effect.timeoutOption(`${LOGIN_FIRST_EVENT_MS} millis`),
      Effect.option,
    );
    if (!isCurrent(gen)) {
      // Cancelled or superseded while waiting: report the plain probe, never a stale flow.
      return { outcome: "guidance" as const, status: before };
    }
    if (flow?.phase === "failed") {
      return { outcome: "guidance" as const, status: withFlow(before) };
    }
    return { outcome: "waiting" as const, status: withFlow(before) };
  });
  const cancelSignIn = Effect.fn("NexusMachine.cancelSignIn")(function* () {
    // Invalidate the generation synchronously first: a login still in its
    // probe or spawn must not resurrect after this no-op kill, and its
    // finalizer must not disown a login started after this cancel.
    generation++;
    const victim = active;
    active = undefined;
    flow = undefined;
    if (victim?.firstEvent)
      yield* Deferred.succeed(victim.firstEvent, undefined).pipe(Effect.ignore);
    if (victim?.kill) yield* victim.kill;
    return withFlow(yield* probe());
  });
  return NexusMachine.of({
    status: status(),
    startSignIn: startSignIn(),
    cancelSignIn: cancelSignIn(),
  });
});

export const layer = Layer.effect(NexusMachine, make());
