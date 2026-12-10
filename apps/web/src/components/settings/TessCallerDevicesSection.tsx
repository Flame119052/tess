import { useEffect, useState } from "react";
import { T, useGT } from "gt-react";
import * as Option from "effect/Option";

import {
  grantTessCallerDevices,
  revokeTessCallerDevices,
  stopTessCallerDeviceUse,
  streamTessCallerDeviceEvents,
} from "@t3tools/client-runtime/tess-runtime";
import type {
  TessCallerDeviceOperation,
  TessCallerDeviceState,
  TessEntityHost,
} from "@t3tools/contracts";
import { callerDeviceHasOperation } from "@t3tools/shared/tessCallerDevice";

import { usePrimaryEnvironmentId } from "~/state/environments";
import { usePreparedConnection } from "~/state/session";
import { Button } from "../ui/button";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { formatWhen, looksGeneratedMachineName } from "./tessFriendly";

/** What a host may borrow over its peer link. Mic and speakers stay on the caller's own voice. */
const LENDABLE: ReadonlyArray<TessCallerDeviceOperation> = [
  "screen_observe",
  "computer_use",
  "browser_use",
  "face_verify",
  "biometric_verify",
];

/**
 * The calling-computer side of Tess on another machine: which paired hosts may borrow this
 * computer's devices, what they are using right now (with a stop), and what they used.
 */
export function TessCallerDevicesSection({
  hosts,
  hostName,
}: {
  readonly hosts: ReadonlyArray<TessEntityHost>;
  readonly hostName: (host: TessEntityHost) => string;
}) {
  const gt = useGT();
  const connection = Option.getOrNull(usePreparedConnection(usePrimaryEnvironmentId()));
  const [state, setState] = useState<TessCallerDeviceState | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [busy, setBusy] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows this machine's caller-device event stream
  useEffect(() => {
    if (connection === null) return;
    const controller = new AbortController();
    void (async () => {
      try {
        const stream = await streamTessCallerDeviceEvents({
          prepared: connection,
          signal: controller.signal,
        });
        const iterator = stream.events[Symbol.asyncIterator]();
        const pump = (): Promise<void> =>
          iterator.next().then(({ done, value }) => {
            if (done === true || controller.signal.aborted) return undefined;
            setUnavailable(false);
            setState(value.state);
            return pump();
          });
        await pump();
      } catch {
        if (!controller.signal.aborted) setUnavailable(true);
      }
    })();
    return () => controller.abort();
  }, [connection]);

  const act = async (run: () => Promise<TessCallerDeviceState | boolean>) => {
    setBusy(true);
    try {
      const next = await run();
      if (typeof next !== "boolean") setState(next);
    } catch {
      setUnavailable(true);
      setBusy(false);
      return;
    }
    setBusy(false);
  };

  const deviceName = (operation: TessCallerDeviceOperation) => {
    switch (operation) {
      case "screen_observe":
        return gt`Screen`;
      case "computer_use":
        return gt`Mouse and keyboard`;
      case "browser_use":
        return gt`Browser`;
      case "face_verify":
        return gt`Face check`;
      case "biometric_verify":
        return gt`Touch ID`;
      case "voice_input":
        return gt`Microphone`;
      case "tts_output":
        return gt`Speakers`;
    }
  };

  const inUse = (host: string, operation: TessCallerDeviceOperation) => {
    switch (operation) {
      case "screen_observe":
        return gt`${{ host }} is looking at this computer's screen`;
      case "computer_use":
        return gt`${{ host }} is using this computer's mouse and keyboard`;
      case "browser_use":
        return gt`${{ host }} is using this computer's browser`;
      case "face_verify":
        return gt`${{ host }} is checking your face on this computer`;
      case "biometric_verify":
        return gt`${{ host }} is asking for Touch ID on this computer`;
      case "voice_input":
        return gt`${{ host }} is using this computer's microphone`;
      case "tts_output":
        return gt`${{ host }} is using this computer's speakers`;
    }
  };

  const outcomeName = (outcome: TessCallerDeviceState["recentAudit"][number]["outcome"]) => {
    switch (outcome) {
      case "completed":
        return gt`used`;
      case "failed":
        return gt`failed`;
      case "refused":
        return gt`refused`;
      case "stopped":
        return gt`stopped`;
    }
  };

  const nameForLabel = (label: string) => {
    const known = hosts.find((host) => host.label === label);
    if (known) return hostName(known);
    return looksGeneratedMachineName(label, label) ? gt`Another computer` : label;
  };
  const localEnvironmentId = state?.localDevice.environmentId;
  const lendable = state
    ? LENDABLE.filter((operation) => callerDeviceHasOperation(state.localDevice, operation))
    : [];
  const pairedHosts = hosts.filter(
    (host): host is TessEntityHost & { readonly environmentId: string } =>
      host.environmentId !== null && host.environmentId !== localEnvironmentId,
  );
  const grantFor = (environmentId: string) =>
    state?.grants.find((grant) => grant.hostEnvironmentId === environmentId);

  return (
    <SettingsSection
      title={gt`Lending this computer`}
      description={gt`When Tess lives on another machine, she can borrow this computer's screen, keyboard, browser or ID checks, only for machines you allow here. Every use is logged.`}
    >
      {connection === null || unavailable ? (
        <SettingsRow
          title={gt`Not available right now`}
          description={gt`This computer's devices can't be reached at the moment.`}
        />
      ) : state === null ? null : (
        <div className="space-y-3 p-3 sm:px-4">
          {state.activeUses.map((use) => (
            <div
              key={use.useId}
              role="status"
              className="flex flex-wrap items-center gap-2 rounded-md border border-primary p-3 text-sm"
            >
              <span className="font-medium">
                {inUse(nameForLabel(use.hostLabel), use.operation)}
              </span>
              <Button
                className="ms-auto"
                size="sm"
                variant="destructive"
                disabled={busy}
                onClick={() => void act(() => stopTessCallerDeviceUse(connection, use.useId))}
              >
                <T>Stop</T>
              </Button>
            </div>
          ))}

          {pairedHosts.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              <T>Pair another machine first. Then you can choose what it may use here.</T>
            </p>
          ) : lendable.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              <T>This computer has nothing it can lend.</T>
            </p>
          ) : (
            pairedHosts.map((host) => {
              const granted = grantFor(host.environmentId);
              return (
                <div key={host.hostId} className="rounded-md border p-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium">{hostName(host)}</span>
                    {granted ? (
                      <Button
                        className="ms-auto"
                        size="sm"
                        variant="ghost"
                        disabled={busy}
                        onClick={() =>
                          void act(() =>
                            revokeTessCallerDevices(connection, {
                              hostEnvironmentId: host.environmentId,
                            }),
                          )
                        }
                      >
                        <T>Stop all</T>
                      </Button>
                    ) : null}
                  </div>
                  <div className="mt-2 flex flex-wrap gap-2">
                    {lendable.map((operation) => {
                      const allowed = granted?.operations.includes(operation) === true;
                      return (
                        <Button
                          key={operation}
                          size="sm"
                          variant={allowed ? "default" : "outline"}
                          aria-pressed={allowed}
                          disabled={busy}
                          onClick={() =>
                            void act(() =>
                              allowed
                                ? revokeTessCallerDevices(connection, {
                                    hostEnvironmentId: host.environmentId,
                                    operations: [operation],
                                  })
                                : grantTessCallerDevices(connection, {
                                    hostEnvironmentId: host.environmentId,
                                    operations: [operation],
                                  }),
                            )
                          }
                        >
                          {deviceName(operation)}
                        </Button>
                      );
                    })}
                  </div>
                </div>
              );
            })
          )}

          {state.recentAudit.length > 0 ? (
            <details className="text-xs text-muted-foreground">
              <summary className="cursor-pointer select-none outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
                <T>Recent use</T>
              </summary>
              <div className="mt-2 space-y-1">
                {state.recentAudit
                  .slice(-8)
                  .reverse()
                  .map((entry) => (
                    <div key={entry.useId}>
                      {formatWhen(entry.startedAt)} · {nameForLabel(entry.hostLabel)} ·{" "}
                      {deviceName(entry.operation)} · {outcomeName(entry.outcome)}
                    </div>
                  ))}
              </div>
            </details>
          ) : null}
        </div>
      )}
    </SettingsSection>
  );
}
