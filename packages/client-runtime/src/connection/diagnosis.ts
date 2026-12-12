import * as DateTime from "effect/DateTime";

import type {
  ConnectionAttemptError,
  ConnectionFailureCause,
  ConnectionHop,
  SupervisorConnectionState,
} from "./model.ts";
import { mFallback, msg } from "gt-i18n";
import type { M } from "gt-i18n";

export type ConnectionHopResult = "ok" | "failed" | "unchecked";

export interface ConnectionDiagnosisHop {
  readonly hop: ConnectionHop;
  readonly label: string;
  readonly result: ConnectionHopResult;
}

export interface ConnectionDiagnosis {
  /** Names the part that failed, e.g. "Mac mini's tunnel is offline". */
  readonly headline: string;
  readonly hops: ReadonlyArray<ConnectionDiagnosisHop>;
  readonly steps: ReadonlyArray<string>;
  readonly facts: ReadonlyArray<readonly [label: string, value: string]>;
}

export interface ConnectionDiagnosisInput {
  readonly hostLabel: string;
  readonly state: SupervisorConnectionState;
  readonly clientVersion?: string | undefined;
  readonly serverVersion?: string | null | undefined;
}

interface Located {
  readonly hop: ConnectionHop;
  readonly cause: ConnectionFailureCause | "offline" | "outdated" | null;
  /** The failure named no hop, so the hops before this one were never probed. */
  readonly guessed?: true;
}

function locate(input: ConnectionDiagnosisInput): Located | null {
  const failure = input.state.lastFailure;
  if (input.state.network === "offline" || input.state.phase === "offline") {
    return { hop: "device", cause: "offline" };
  }
  if (failure?._tag === "ConnectionBlockedError" && failure.serverUpdateRequired) {
    return { hop: "server", cause: "outdated" };
  }
  if (failure?.hop !== undefined) {
    return { hop: failure.hop, cause: failure.failureCause ?? null };
  }
  if (failure !== null) {
    const unreachable =
      failure.reason === "network" ||
      failure.reason === "timeout" ||
      failure.reason === "transport";
    return { hop: unreachable ? "device" : "server", cause: null, guessed: true };
  }
  return null;
}

function headline(
  host: string,
  located: Located,
  failure: ConnectionAttemptError | null,
  resolve: M,
): string {
  switch (located.cause) {
    case "offline":
      return resolve(msg("This device is offline"));
    case "outdated":
      return resolve(msg`${{ host }} runs an older Tess`);
    case "clock_skew":
      return resolve(msg("This device's clock is off"));
    case "session_expired":
      return resolve(msg`This device's session on ${{ host }} expired`);
    case "session_revoked":
      return resolve(msg`This device's access to ${{ host }} was revoked`);
    case "missing_credential":
      return resolve(msg`Tess on ${{ host }} did not receive this device's sign-in`);
    case "dpop_proof_rejected":
      return resolve(msg`Tess on ${{ host }} rejected this device's sign-in proof`);
    case "timeout":
      return resolve(msg`${{ host }} did not answer in time`);
    case "dns":
      return resolve(msg`${{ host }}'s address did not resolve`);
    case "tls":
      return resolve(msg`Secure connection to ${{ host }} failed`);
    case "refused":
      return resolve(msg`${{ host }} refused the connection`);
    case null:
      break;
  }
  switch (located.hop) {
    case "device":
      return resolve(msg("This device could not prepare the connection"));
    case "server":
      if (failure?.reason === "permission") {
        return resolve(msg`This device does not have permission to access ${{ host }}`);
      }
      return failure?.reason === "authentication"
        ? resolve(msg`Tess on ${{ host }} did not accept this device`)
        : resolve(msg`Tess on ${{ host }} did not answer`);
  }
}

function steps(
  host: string,
  located: Located,
  failure: ConnectionAttemptError | null,
  resolve: M,
): string[] {
  switch (located.cause) {
    case "offline":
      return [resolve(msg("Connect this device to the internet. Tess reconnects on its own."))];
    case "outdated":
      return [resolve(msg`Update Tess on ${{ host }}.`)];
    case "clock_skew":
      return [
        resolve(
          msg`Turn on automatic date and time on this device and on ${{ host }}, then retry.`,
        ),
      ];
    case "session_expired":
      return [
        resolve(
          msg`This device's session on ${{ host }} expired. Pair it again with a new pairing link from ${{ host }}.`,
        ),
      ];
    case "session_revoked":
      return [
        resolve(
          msg`This device's access to ${{ host }} was revoked. Pair it again with a new pairing link from ${{ host }}.`,
        ),
      ];
    case "missing_credential":
      return [
        resolve(
          msg`Check whether a reverse proxy in front of ${{ host }} is stripping the Authorization header, or pair this device again with a new pairing link from ${{ host }}.`,
        ),
      ];
    case "dpop_proof_rejected":
      return [
        resolve(
          msg`Retry. If it keeps failing, check any proxy between this device and ${{ host }}, or pair this device again.`,
        ),
      ];
    case "timeout":
    case "dns":
    case "tls":
    case "refused":
      return [
        resolve(msg`Make sure ${{ host }} is awake and Tess is running on it.`),
        resolve(msg("A VPN or firewall can block this address. Try another route.")),
      ];
    case null:
      break;
  }
  switch (located.hop) {
    case "device":
      return [
        resolve(msg("Restart Tess on this device.")),
        resolve(msg`If it keeps failing, remove ${{ host }} from this device and add it again.`),
      ];
    case "server":
      if (failure?.reason === "permission") {
        return [
          resolve(
            msg`This device's sign-in to ${{ host }} does not grant the required access. Pair it again with a pairing link from ${{ host }} that grants the needed permissions.`,
          ),
        ];
      }
      return failure?.reason === "authentication"
        ? [
            resolve(
              msg`This device's sign-in to ${{ host }} expired or was revoked. Pair it again with a new pairing link from ${{ host }}.`,
            ),
          ]
        : [
            resolve(msg`Make sure Tess is running on ${{ host }}.`),
            resolve(msg("Retry. If it keeps failing, copy the diagnostics.")),
          ];
  }
}

const HOP_ORDER = ["device", "server"] as const;

function hopLabel(hop: ConnectionHop, host: string, resolve: M): string {
  switch (hop) {
    case "device":
      return resolve(msg("This device"));
    case "server":
      return resolve(msg`Tess on ${{ host }}`);
  }
}

/**
 * Turns a connection state into what failed, in order, and what to try. Returns
 * null when nothing has failed. Web and mobile render this same model.
 */
export function presentConnectionDiagnosis(
  input: ConnectionDiagnosisInput,
  resolve: M = mFallback,
): ConnectionDiagnosis | null {
  const located = locate(input);
  if (located === null) return null;
  const host = input.hostLabel;
  const failure = input.state.lastFailure;
  const order: ReadonlyArray<ConnectionHop> = HOP_ORDER;
  const failedIndex = order.indexOf(located.hop);
  const hops = order.map((hop, index): ConnectionDiagnosisHop => ({
    hop,
    label: hopLabel(hop, host, resolve),
    result:
      index === failedIndex
        ? "failed"
        : index < failedIndex && located.guessed !== true
          ? "ok"
          : "unchecked",
  }));

  const httpStatus = failure !== null ? failure.httpStatus : undefined;
  const facts: Array<readonly [string, string]> = [];
  const add = (label: string, value: string | number | null | undefined) => {
    if (value !== null && value !== undefined && value !== "") facts.push([label, String(value)]);
  };
  add(
    resolve(msg({ context: "diagnostics field label" })`Cause`),
    located.cause ?? failure?.reason,
  );
  add(resolve(msg("HTTP status")), httpStatus);
  add(
    resolve(msg({ context: "diagnostics field label" })`Attempts`),
    input.state.attempt > 0 ? input.state.attempt : null,
  );
  add(
    resolve(msg("Next retry")),
    input.state.retryAt === null
      ? null
      : DateTime.formatIso(DateTime.makeUnsafe(input.state.retryAt)),
  );
  add(
    resolve(msg({ context: "diagnostics field label" })`Route`),
    resolve(msg({ context: "connection route" })`Direct`),
  );
  add(resolve(msg("App version")), input.clientVersion);
  add(resolve(msg("Host version")), input.serverVersion);
  add(resolve(msg({ context: "diagnostics field label" })`Error`), failure?.detail);
  add(resolve(msg("Trace ID")), failure?.traceId);

  return {
    headline: headline(host, located, failure, resolve),
    hops,
    steps: steps(host, located, failure, resolve),
    facts,
  };
}

const HOP_MARK = { ok: "ok", failed: "FAILED", unchecked: "not checked" } as const;

/** One plain-text block for bug reports. */
export function connectionDiagnosisText(hostLabel: string, diagnosis: ConnectionDiagnosis): string {
  return [
    `Tess connection to ${hostLabel}: ${diagnosis.headline}`,
    "",
    ...diagnosis.hops.map((hop) => `${hop.label}: ${HOP_MARK[hop.result]}`),
    "",
    ...diagnosis.facts.map(([label, value]) => `${label}: ${value}`),
  ].join("\n");
}
