import type { RuntimeMode } from "@t3tools/contracts";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  acpPermissionDisposition,
  type AcpPermissionDisposition,
} from "@t3tools/provider-acp/server/clientPolicy";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

/** `--acp` is hidden from `qodercli --help` but documented at docs.qoder.com/cli/acp. */
const QODER_ACP_ARGS = ["--acp"] as const;

/** Qoder 1.1.114 session modes (its ACP `mode` select and `session/set_mode`). */
const QODER_MODE = {
  default: "default",
  acceptEdits: "acceptEdits",
  auto: "auto",
  yolo: "yolo",
} as const;
type QoderModeId = (typeof QODER_MODE)[keyof typeof QODER_MODE];

/**
 * Every T3 runtime mode has a native Qoder mode: Supervised is `default`, Auto-accept
 * edits is `acceptEdits`, Auto is `auto` (Qoder's safety classifier) and Full access is
 * `yolo`. Qoder's `dontAsk` (refuse instead of asking) has no T3 counterpart.
 */
export const QODER_SUPPORTED_RUNTIME_MODES = [
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
] as const satisfies ReadonlyArray<RuntimeMode>;

/** An explicit approval or sandbox override keeps Qoder in `default`, so every ask reaches T3. */
export function qoderSessionModeForPolicy(
  policy: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
): QoderModeId {
  if (policy.approvalPolicy !== undefined || policy.sandboxPolicy !== undefined) {
    return QODER_MODE.default;
  }
  switch (policy.runtimeMode) {
    case "auto-accept-edits":
      return QODER_MODE.acceptEdits;
    case "auto":
      return QODER_MODE.auto;
    case "full-access":
      return QODER_MODE.yolo;
    default:
      return QODER_MODE.default;
  }
}

export function qoderRuntimeModeForSessionMode(modeId: string): RuntimeMode | undefined {
  switch (modeId) {
    case QODER_MODE.default:
      return "approval-required";
    case QODER_MODE.acceptEdits:
      return "auto-accept-edits";
    case QODER_MODE.auto:
      return "auto";
    case QODER_MODE.yolo:
      return "full-access";
    default:
      return undefined;
  }
}

/**
 * In `auto` Qoder's classifier already approved what it could, so what it still asks
 * about goes to the user; T3's policy must not approve a classifier refusal.
 */
export function qoderPermissionDisposition(
  policy: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
  request: EffectAcpSchema.RequestPermissionRequest,
): AcpPermissionDisposition {
  return qoderSessionModeForPolicy(policy) === QODER_MODE.auto
    ? "ask"
    : acpPermissionDisposition(policy, request);
}

const isAcpRequestError = Schema.is(EffectAcpErrors.AcpRequestError);

/** Qoder answers an unauthenticated `session/new` or prompt with ACP's auth_required (-32000). */
export function qoderRequiresSignIn(cause: unknown): boolean {
  return (
    isAcpRequestError(cause) &&
    cause.code === -32000 &&
    /auth|log ?in|sign/i.test(cause.errorMessage)
  );
}

export interface QoderAcpRuntimeInput extends Omit<
  AcpSessionRuntime.AcpSessionRuntimeOptions,
  "authMethodId" | "spawn"
> {
  readonly command: string;
  readonly environment?: NodeJS.ProcessEnv;
}

export const makeQoderAcpRuntime = Effect.fn("QoderAcpSupport.makeQoderAcpRuntime")(function* (
  input: QoderAcpRuntimeInput,
): Effect.fn.Return<
  AcpSessionRuntime.AcpSessionRuntime["Service"],
  EffectAcpErrors.AcpError,
  ChildProcessSpawner.ChildProcessSpawner | SecureRandom.SecureRandom | Scope.Scope
> {
  const { command, environment, ...runtimeOptions } = input;
  const context = yield* Layer.build(
    AcpSessionRuntime.layer({
      ...runtimeOptions,
      spawn: {
        command,
        args: [...QODER_ACP_ARGS],
        cwd: input.cwd,
        ...(environment === undefined ? {} : { env: environment }),
      },
    }),
  );
  return yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(Effect.provide(context));
});
