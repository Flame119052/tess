import type { IdentityVerificationAttestation, TessDeviceRouteDecision } from "@t3tools/contracts";
import { chooseTessToolDevice } from "@t3tools/shared/tessCallerDevice";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as TessToolRegistry from "../TessToolRegistry.ts";
import * as TessCallerDeviceRemote from "./TessCallerDeviceRemote.ts";
import * as TessLocalDevices from "./TessLocalDevices.ts";

/** Host hardware changes rarely; a short cache keeps the per-call probe off the turn's hot path. */
const HOST_DEVICE_CACHE = Duration.seconds(30);

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

interface PreparedDeviceTool {
  readonly decision: TessDeviceRouteDecision;
  readonly refusal?: TessToolRegistry.TessToolExecutionResult;
  readonly execute: (confirmation?: {
    readonly fingerprint: string;
    readonly ownerProof?: IdentityVerificationAttestation;
  }) => Effect.Effect<
    TessToolRegistry.TessToolExecutionResult,
    TessToolRegistry.TessToolExecutionError
  >;
}

/**
 * Runs a device-bound tool on the right machine: the host when it has the device and the tool is
 * not the owner's own surface, otherwise the calling computer over its peer link. A call routed
 * to the caller that is refused or unreachable fails with a typed error; it never quietly runs
 * on the host's screen or browser instead.
 */
export class TessDeviceToolRouter extends Context.Service<
  TessDeviceToolRouter,
  {
    readonly prepare: (
      tool: TessToolRegistry.TessToolDefinition & {
        readonly device: TessToolRegistry.TessToolDevice;
      },
      args: Readonly<Record<string, unknown>>,
      context: TessToolRegistry.TessToolExecutionContext,
    ) => Effect.Effect<PreparedDeviceTool>;
  }
>()("t3/tess/callerDevices/TessDeviceToolRouter") {}

const errorOutput = (value: Record<string, unknown>) =>
  encodeJson(value).pipe(Effect.orElseSucceed(() => '{"error":"device call failed"}'));

export const layer = Layer.effect(
  TessDeviceToolRouter,
  Effect.gen(function* () {
    const localDevices = yield* TessLocalDevices.TessLocalDevices;
    const environment = yield* ServerEnvironment.ServerEnvironment;
    const remote = yield* TessCallerDeviceRemote.TessCallerDeviceRemote;
    const hostDevice = yield* Effect.cachedWithTTL(localDevices.probe, HOST_DEVICE_CACHE);

    const prepare = Effect.fn("TessDeviceToolRouter.prepare")(function* (
      tool: TessToolRegistry.TessToolDefinition & {
        readonly device: TessToolRegistry.TessToolDevice;
      },
      args: Readonly<Record<string, unknown>>,
      context: TessToolRegistry.TessToolExecutionContext,
    ) {
      const decision = chooseTessToolDevice({
        operation: tool.device.operation,
        userSurface: tool.device.userSurface,
        hostEnvironmentId: yield* environment.getEnvironmentId,
        hostDevice: yield* hostDevice,
        callingDevice: context.callingDevice,
      });
      if (decision.target === "host") {
        return {
          decision,
          execute: () => tool.execute(args, context),
        } satisfies PreparedDeviceTool;
      }

      const refuse = Effect.fn("TessDeviceToolRouter.refuse")(function* (
        error: string,
        refusal: string,
      ) {
        const result = { isError: true, output: yield* errorOutput({ error, refusal }) };
        return { decision, refusal: result, execute: () => Effect.succeed(result) };
      });

      if (decision.target === "unavailable" || decision.callerEnvironmentId === undefined) {
        return yield* refuse(
          `Neither this host nor the calling computer has a device for ${tool.device.operation}.`,
          "capability_missing",
        );
      }
      const input = {
        callerEnvironmentId: decision.callerEnvironmentId,
        sessionId: context.sessionId,
        operation: tool.device.operation,
        action: tool.name,
        inputJson: yield* encodeJson(args).pipe(Effect.orElseSucceed(() => "{}")),
      };
      const authorization = yield* remote
        .run({
          ...input,
          authorizationOnly: true,
          executionId: `${context.turnId}:${context.callId}:authorize`,
        })
        .pipe(Effect.result);
      if (authorization._tag === "Failure") {
        return yield* refuse(authorization.failure.detail, authorization.failure.refusal);
      }
      if (!authorization.success.ok) {
        return yield* refuse(
          authorization.success.failure ?? "The calling computer declined the tool.",
          authorization.success.refusal ?? "execution_failed",
        );
      }

      const execute = Effect.fn("TessDeviceToolRouter.execute")(function* (confirmation?: {
        readonly fingerprint: string;
        readonly ownerProof?: IdentityVerificationAttestation;
      }) {
        const answer = yield* remote
          .run({
            ...input,
            executionId: `${context.turnId}:${context.callId}`,
            ...(confirmation !== undefined ? { confirmedAction: confirmation.fingerprint } : {}),
            ...(confirmation?.ownerProof !== undefined
              ? { ownerProof: confirmation.ownerProof }
              : {}),
          })
          .pipe(Effect.result);
        if (answer._tag === "Failure") {
          return (yield* refuse(answer.failure.detail, answer.failure.refusal)).refusal;
        }
        if (!answer.success.ok || answer.success.outputJson === undefined) {
          return (yield* refuse(
            answer.success.failure ?? "The calling computer could not run the tool.",
            answer.success.refusal ?? "execution_failed",
          )).refusal;
        }
        return {
          output: answer.success.outputJson,
          ...(answer.success.toolError === true ? { isError: true } : {}),
        };
      });
      return { decision, execute } satisfies PreparedDeviceTool;
    });

    return TessDeviceToolRouter.of({ prepare });
  }),
);
