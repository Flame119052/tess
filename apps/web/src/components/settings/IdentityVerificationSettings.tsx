import type { EnvironmentId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { CameraIcon, FingerprintIcon, RotateCcwIcon, ShieldCheckIcon } from "lucide-react";
import { useState } from "react";

import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { m as resolveMessage } from "~/i18n/messages";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { SettingsRow, SettingsSection } from "./settingsLayout";

function readiness(value: boolean, ready: string, missing: string) {
  return value ? ready : missing;
}

export function IdentityVerificationSettings(props: {
  readonly environmentId: EnvironmentId;
  readonly canManage: boolean;
  readonly canVerify: boolean;
  readonly updateSettings: (patch: {
    identityFaceSimilarityThreshold?: number;
    identityTouchIdFallbackEnabled?: boolean;
  }) => void;
}) {
  const gt = useGT();
  const target = { environmentId: props.environmentId, input: {} };
  const status = useEnvironmentQuery(serverEnvironment.identityStatus(target));
  const enroll = useAtomCommand(serverEnvironment.identityEnroll, "identity enrollment");
  const reset = useAtomCommand(serverEnvironment.identityReset, "identity reset");
  const verify = useAtomCommand(serverEnvironment.identityVerify, "identity verification test");
  const [pending, setPending] = useState<"enroll" | "reset" | "verify" | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const data = status.data;
  const threshold = data?.settings.similarityThreshold ?? 0.68;

  async function runVerify() {
    const result = await verify({
      environmentId: props.environmentId,
      input: {
        action: gt("Test identity verification"),
        reason: gt("Confirm that face or Touch ID verification is working on this machine."),
      },
    });
    if (result._tag !== "Success") return result;
    setMessage(
      result.value.verified
        ? gt("Verification succeeded using {method}.", { method: result.value.method })
        : gt("Verification did not pass: {reason}.", { reason: result.value.reason }),
    );
    return result;
  }

  async function run(kind: "enroll" | "reset" | "verify") {
    setPending(kind);
    setMessage(null);
    const result =
      kind === "verify"
        ? await runVerify()
        : await (kind === "enroll" ? enroll : reset)({
            environmentId: props.environmentId,
            input: {},
          });
    if (result._tag === "Success") {
      if (kind !== "verify") {
        setMessage(kind === "enroll" ? gt("Face profile enrolled.") : gt("Face profile reset."));
      }
      status.refresh();
    } else if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setMessage(
        failure instanceof Error
          ? (thrownErrorMessage(failure, resolveMessage) ?? failure.message)
          : gt("Identity verification action failed."),
      );
    }
    setPending(null);
  }

  return (
    <SettingsSection
      id="identity-verification"
      title={gt("Identity verification")}
      icon={<ShieldCheckIcon aria-hidden className="size-4" />}
    >
      <SettingsRow
        title={gt("On-device requester verification")}
        description={
          data === null
            ? (status.error ?? gt("Checking this machine…"))
            : data.supported
              ? gt(
                  "Agents can ask for the device owner before sensitive actions. Camera frames stay in memory; only the encrypted face embedding stays on this machine.",
                )
              : gt("Identity verification is currently supported only on macOS servers.")
        }
        control={
          data?.supported ? (
            <span className="rounded-full border border-border px-2 py-0.5 text-xs text-muted-foreground">
              {data.enrolled ? gt("Enrolled") : gt("Not enrolled")}
            </span>
          ) : undefined
        }
      />
      {data?.supported ? (
        <>
          <SettingsRow
            title={gt("Readiness")}
            description={
              <span className="flex flex-wrap gap-x-3 gap-y-1">
                <span className="inline-flex items-center gap-1">
                  <CameraIcon aria-hidden className="size-3" />
                  {readiness(
                    data.cameraAvailable && data.cameraPermission !== "denied",
                    gt("camera ready"),
                    gt("camera unavailable"),
                  )}
                </span>
                <span>
                  {readiness(data.modelAvailable, gt("model ready"), gt("face model missing"))}
                </span>
                <span className="inline-flex items-center gap-1">
                  <FingerprintIcon aria-hidden className="size-3" />
                  {readiness(
                    data.touchIdAvailable,
                    gt("Touch ID ready"),
                    gt("Touch ID unavailable"),
                  )}
                </span>
              </span>
            }
            control={
              <Button
                size="sm"
                variant="outline"
                disabled={status.isPending}
                onClick={status.refresh}
              >
                <RotateCcwIcon aria-hidden />
                <T>Refresh</T>
              </Button>
            }
          />
          <SettingsRow
            title={gt("Face profile")}
            description={gt(
              "Enroll several live camera frames as this machine's owner profile, or remove the local embedding.",
            )}
            control={
              <div className="flex gap-2">
                <Button
                  size="sm"
                  disabled={!props.canManage || pending !== null}
                  onClick={() => void run("enroll")}
                >
                  {pending === "enroll"
                    ? gt("Enrolling…")
                    : data.enrolled
                      ? gt("Re-enroll")
                      : gt("Enroll")}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!props.canManage || !data.enrolled || pending !== null}
                  onClick={() => void run("reset")}
                >
                  {pending === "reset" ? gt("Resetting…") : gt("Reset")}
                </Button>
              </div>
            }
          />
          <SettingsRow
            title={gt("Similarity threshold")}
            description={gt(
              "Higher values are stricter. Lower values tolerate lighting and camera differences but accept weaker matches.",
            )}
            control={
              <div className="flex min-w-48 items-center gap-2">
                <Input
                  aria-label={gt("Face similarity threshold")}
                  type="range"
                  min={0.5}
                  max={0.95}
                  step={0.01}
                  value={threshold}
                  disabled={!props.canManage}
                  onChange={(event) =>
                    props.updateSettings({
                      identityFaceSimilarityThreshold: Number(event.target.value),
                    })
                  }
                />
                <span className="w-10 text-right text-xs text-muted-foreground">
                  {threshold.toFixed(2)}
                </span>
              </div>
            }
          />
          <SettingsRow
            title={gt("Touch ID fallback")}
            description={gt(
              "Allow macOS device-owner authentication when the camera is unavailable, dark, or the person prefers Touch ID.",
            )}
            control={
              <Switch
                checked={data.settings.touchIdFallbackEnabled}
                disabled={!props.canManage}
                aria-label={gt("Allow Touch ID fallback")}
                onCheckedChange={(enabled) =>
                  props.updateSettings({ identityTouchIdFallbackEnabled: enabled })
                }
              />
            }
          />
          <SettingsRow
            title={gt("Test verification")}
            description={
              message ??
              gt(
                "Run the same verification prompt an agent triggers, without approving any other action.",
              )
            }
            control={
              <Button
                size="sm"
                variant="outline"
                disabled={!props.canVerify || pending !== null}
                onClick={() => void run("verify")}
              >
                {pending === "verify" ? gt("Verifying…") : gt("Test")}
              </Button>
            }
          />
        </>
      ) : null}
    </SettingsSection>
  );
}
