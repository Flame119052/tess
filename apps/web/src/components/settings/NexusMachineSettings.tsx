import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  NexusMachineOpencodeRouting,
  NexusMachineStatus,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useEffect, useState } from "react";

import { peerLinkEnvironment, useNexusMachineStatus } from "~/state/peerLinks";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { SettingsSection } from "./settingsLayout";

function CommandBlock({ command }: { readonly command: string }) {
  return (
    <code className="block overflow-x-auto rounded-md bg-muted px-2.5 py-2 font-mono text-xs break-all select-all">
      {command}
    </code>
  );
}

function OpencodeRoutingDetails({ routing }: { readonly routing: NexusMachineOpencodeRouting }) {
  const gt = useGT();
  const messages = {
    current: gt`Nexus is connected to OpenCode. To restore your previous settings, run this command.`,
    "missing-or-disabled": gt`Connect OpenCode on this machine, then refresh.`,
    "stale-key": gt`OpenCode has an old Nexus key. Reconnect it, then refresh.`,
    "unsupported-residency": gt`Nexus cannot use OpenCode in this data region.`,
    exhausted: gt`Nexus reports that your included usage has run out.`,
    unknown: gt`Check the Nexus connection in a terminal on this machine.`,
  };
  const command =
    routing === "current"
      ? "nexus opencode off"
      : routing === "missing-or-disabled" || routing === "stale-key"
        ? "nexus opencode"
        : routing === "unknown"
          ? "nexus opencode status"
          : null;
  return (
    <div className="space-y-2">
      <p className="text-sm">{messages[routing]}</p>
      {command ? <CommandBlock command={command} /> : null}
    </div>
  );
}

function NexusStatusDetails({ status }: { readonly status: NexusMachineStatus }) {
  const gt = useGT();
  const expiresDay = status.keyExpiresAt?.slice(0, 10);
  const expired = expiresDay !== undefined && expiresDay < status.checkedAt.slice(0, 10);
  return (
    <div className="space-y-2">
      {status.state === "signed-in" ? (
        <p className="text-sm">
          {gt`Signed in to Nexus on this machine.`}
          {status.cliVersion ? gt` Nexus CLI ${{ version: status.cliVersion }}.` : null}
          {expiresDay
            ? expired
              ? gt` This machine's key expired on ${{ day: expiresDay }}.`
              : gt` This machine's key expires on ${{ day: expiresDay }}.`
            : null}
          {status.backendLabel ? gt` Key stored in ${{ backend: status.backendLabel }}.` : null}
        </p>
      ) : null}
      {status.state === "signed-in" && status.message ? (
        <p className="text-sm text-muted-foreground">{status.message}</p>
      ) : null}
      {status.state !== "signed-in" ? (
        <p className="text-sm text-muted-foreground">{status.message}</p>
      ) : null}
      {status.installCommand ? <CommandBlock command={status.installCommand} /> : null}
      {status.signInCommand ? <CommandBlock command={status.signInCommand} /> : null}
      {status.pasteCodeCommand ? (
        <div className="space-y-1">
          <p className="text-xs text-muted-foreground">
            <T>
              If the browser page opens somewhere else, approve it there, then paste the code in a
              terminal on this machine:
            </T>
          </p>
          <CommandBlock command={status.pasteCodeCommand} />
        </div>
      ) : null}
      {status.state === "signed-in" && status.opencodeRouting ? (
        <OpencodeRoutingDetails routing={status.opencodeRouting} />
      ) : null}
    </div>
  );
}

/** Per-machine Nexus sign-in via the local CLI; the key stays on that machine, never copied.
 * Separate from Fireworks Platform API keys; signing in alone does not prove an active Pro plan. */
export function NexusMachineSettings({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const query = useNexusMachineStatus(environmentId);
  const status = query.data?.status;
  const startSignIn = useAtomCommand(peerLinkEnvironment.startNexusSignIn, {
    label: "start Nexus sign-in",
    reportFailure: false,
  });
  const cancelSignIn = useAtomCommand(peerLinkEnvironment.cancelNexusSignIn, {
    label: "cancel Nexus sign-in",
    reportFailure: false,
  });
  const canManage = useAtomValue(
    peerLinkEnvironment.startNexusSignIn.permissionAtom(environmentId),
  );
  // One command at a time from this client; the server reserve is the authority for overlapping clients.
  const [commandPending, setCommandPending] = useState(false);
  const runStartSignIn = () => {
    if (commandPending) return;
    setCommandPending(true);
    void startSignIn({ environmentId, input: {} }).finally(() => setCommandPending(false));
  };
  const runCancelSignIn = () => {
    if (commandPending) return;
    setCommandPending(true);
    void cancelSignIn({ environmentId, input: {} }).finally(() => setCommandPending(false));
  };
  const waiting = status?.signIn?.phase === "waiting";
  const refresh = query.refresh;

  // A started browser sign-in finishes on this machine, not in this client;
  // reread while it waits so completion shows up without leaving Settings.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls the machine's sign-in while a browser flow this client started is waiting
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(refresh, 3_000);
    return () => clearInterval(timer);
  }, [waiting, refresh]);

  return (
    <NexusMachineStatusView
      status={status}
      error={query.error ? String(query.error) : null}
      isPending={query.isPending}
      canManage={canManage === true}
      commandPending={commandPending}
      onStart={runStartSignIn}
      onCancel={runCancelSignIn}
      onRefresh={refresh}
    />
  );
}

export function NexusMachineStatusView({
  status,
  error,
  isPending,
  canManage,
  commandPending,
  onStart,
  onCancel,
  onRefresh,
}: {
  readonly status: NexusMachineStatus | undefined;
  readonly error: string | null;
  readonly isPending: boolean;
  readonly canManage: boolean;
  readonly commandPending: boolean;
  readonly onStart: () => void;
  readonly onCancel: () => void;
  readonly onRefresh: () => void;
}) {
  const gt = useGT();
  const waiting = status?.signIn?.phase === "waiting";
  const authorizationUrl = status?.signIn?.authorizationUrl;
  return (
    <SettingsSection
      title={gt`Nexus sign-in`}
      headerAction={
        status && status.state !== "signed-in" && !waiting ? (
          <Button
            size="sm"
            variant="outline"
            disabled={!canManage || commandPending}
            onClick={onStart}
          >
            {gt`Sign in`}
          </Button>
        ) : waiting ? (
          <Button
            size="sm"
            variant="outline"
            disabled={!canManage || commandPending}
            onClick={onCancel}
          >
            {gt`Cancel sign-in`}
          </Button>
        ) : (
          <Button size="sm" variant="outline" onClick={onRefresh} disabled={isPending}>
            {gt`Refresh`}
          </Button>
        )
      }
    >
      <div className="space-y-3 px-3 py-3 sm:px-4">
        {error ? (
          <p className="text-sm text-muted-foreground">{error}</p>
        ) : status ? (
          <>
            <NexusStatusDetails status={status} />
            {waiting ? (
              <div className="space-y-2">
                <p className="text-sm">
                  <T>Waiting for sign-in on this machine.</T>
                </p>
                {authorizationUrl ? (
                  <p className="text-sm">
                    <a
                      className="font-medium underline underline-offset-4"
                      href={authorizationUrl}
                      target="_blank"
                      rel="noreferrer"
                    >
                      <T>Open the sign-in page</T>
                    </a>{" "}
                    <T>on this machine, then finish there.</T>
                  </p>
                ) : null}
              </div>
            ) : null}
            {status.signIn?.phase === "failed" && status.signIn.message ? (
              <p className="text-sm text-muted-foreground">{status.signIn.message}</p>
            ) : null}
            {status.signIn?.phase === "succeeded" && status.state !== "signed-in" ? (
              <p className="text-sm text-muted-foreground">
                <T>Sign-in finished. Refresh to see this machine signed in.</T>
              </p>
            ) : null}
          </>
        ) : (
          <p className="text-sm text-muted-foreground">
            <T>Checking this machine…</T>
          </p>
        )}
        <p className="text-xs text-muted-foreground">
          <T>
            Sign in to Nexus on each machine. Some listed models may require a different plan or
            charge a connected account.
          </T>{" "}
          <T>Signing in alone does not prove an active Pro plan.</T>
        </p>
      </div>
    </SettingsSection>
  );
}
