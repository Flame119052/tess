import { useEffect, useId, useState } from "react";
import { T, useGT } from "gt-react";
import { CheckIcon, MinusIcon, RefreshCwIcon, XIcon } from "lucide-react";

import { tessEntityMachineReady } from "@t3tools/contracts";
import type {
  TessEntityAuditEntry,
  TessEntityAuthStatus,
  TessEntityHost,
  TessEntityHostPlatform,
  TessEntityStatus,
  TessEntityTailscaleNode,
} from "@t3tools/contracts";

import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { useStableCallback } from "../../hooks/useStableCallback";
import { Switch } from "../ui/switch";
import { FoldedSettingsSection } from "./FoldedSettingsSection";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { TessCallerDevicesSection } from "./TessCallerDevicesSection";
import {
  formatWhen,
  friendlyMachineName,
  plainAuditDetail,
  plainErrorMessage,
} from "./tessFriendly";

const jsonHeaders = { "content-type": "application/json" };
const post = async (path: string, body: unknown) => {
  const response = await fetch(path, {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    const payload = (await response.json().catch(() => null)) as {
      error?: string;
      message?: string;
      install?: { message?: string; downloadUrl?: string };
    } | null;
    const error = new Error(payload?.message ?? payload?.error ?? response.statusText) as Error & {
      status?: number;
      payload?: typeof payload;
    };
    error.status = response.status;
    error.payload = payload;
    throw error;
  }
  return response.json();
};
const get = async <A,>(path: string): Promise<A> => {
  const response = await fetch(path);
  if (!response.ok) throw new Error(response.statusText);
  return response.json();
};
const base64 = (buffer: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(buffer)));

export function TessMachinesSettings() {
  const [status, setStatus] = useState<TessEntityStatus | null>(null);
  const [hosts, setHosts] = useState<TessEntityHost[]>([]);
  const [nodes, setNodes] = useState<TessEntityTailscaleNode[]>([]);
  const [tailscaleConnected, setTailscaleConnected] = useState<boolean | null>(null);
  const [auth, setAuth] = useState<TessEntityAuthStatus | null>(null);
  const [auditEntries, setAuditEntries] = useState<TessEntityAuditEntry[]>([]);
  const [pairingCodes, setPairingCodes] = useState<Record<string, string>>({});
  const [pairingNotices, setPairingNotices] = useState<
    Record<string, { kind: "code" | "install"; message: string; downloadUrl?: string }>
  >({});
  const [password, setPassword] = useState("");
  const [totpSecret, setTotpSecret] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [authNotice, setAuthNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const gt = useGT();
  const notReadyYet = gt`Not ready yet`;
  const moveReadinessId = useId();
  const failoverReadinessId = useId();

  const refresh = useStableCallback(async () => {
    try {
      const [nextStatus, hostResponse, tailscale, nextAuth, audit] = await Promise.all([
        get<TessEntityStatus>("/api/tess/entity/status"),
        get<{ hosts: TessEntityHost[] }>("/api/tess/entity/hosts"),
        // Tailscale not installed is a routine state, not an error worth a banner.
        get<{ available: boolean; nodes: TessEntityTailscaleNode[] }>(
          "/api/tess/entity/tailscale",
        ).catch(() => ({ available: false, nodes: [] as TessEntityTailscaleNode[] })),
        get<TessEntityAuthStatus>("/api/tess/entity/auth/status"),
        get<{ entries: TessEntityAuditEntry[] }>("/api/tess/entity/audit").catch(() => ({
          entries: [] as TessEntityAuditEntry[],
        })),
      ]);
      setStatus(nextStatus);
      setHosts(hostResponse.hosts);
      setNodes(tailscale.nodes);
      setTailscaleConnected(tailscale.available);
      setAuth(nextAuth);
      setAuditEntries(audit.entries);
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the machine roster synchronized with the server's live entity ownership state while this page is mounted.
  useEffect(() => {
    const initial = window.setTimeout(() => void refresh(), 0);
    const interval = window.setInterval(() => void refresh(), 5_000);
    return () => {
      window.clearTimeout(initial);
      window.clearInterval(interval);
    };
  }, [refresh]);

  const act = async (operation: () => Promise<unknown>) => {
    setBusy(true);
    setAuthNotice(null);
    try {
      await operation();
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
    setBusy(false);
  };

  const setupPassword = () =>
    act(async () => {
      const challenge = await post("/api/tess/entity/auth/challenge", {
        action: "tess-entity-auth-register",
      });
      await post("/api/tess/entity/auth/register", {
        challengeId: challenge.challengeId,
        method: totpSecret.trim() ? "password_totp" : "password",
        relyingPartyId: challenge.relyingPartyId ?? window.location.hostname,
        password,
        ...(totpSecret.trim() ? { totpSecret: totpSecret.trim() } : {}),
      });
      setPassword("");
      setTotpSecret("");
      setAuthNotice(gt`Backup password saved.`);
    });

  const setupPasskey = () =>
    act(async () => {
      if (!window.PublicKeyCredential) throw new Error(gt`This browser does not support passkeys.`);
      const challenge = await post("/api/tess/entity/auth/challenge", {
        action: "tess-entity-auth-register",
      });
      const challengeBytes = new TextEncoder().encode(challenge.nonce);
      const relyingPartyId = challenge.relyingPartyId ?? window.location.hostname;
      const credential = (await navigator.credentials.create({
        publicKey: {
          challenge: challengeBytes,
          rp: { name: "Tess", id: relyingPartyId },
          user: {
            id: crypto.getRandomValues(new Uint8Array(32)),
            name: "tess-owner",
            displayName: "Tess owner",
          },
          pubKeyCredParams: [
            { type: "public-key", alg: -7 },
            { type: "public-key", alg: -8 },
          ],
          authenticatorSelection: { userVerification: "required" },
          attestation: "none",
        },
      })) as PublicKeyCredential | null;
      if (credential === null) throw new Error(gt`Passkey setup was cancelled.`);
      const response = credential.response as AuthenticatorAttestationResponse;
      await post("/api/tess/entity/auth/register", {
        challengeId: challenge.challengeId,
        method: "passkey",
        relyingPartyId,
        passkeyAttestation: {
          credentialId: credential.id,
          clientDataJSON: base64(response.clientDataJSON),
          attestationObject: base64(response.attestationObject),
        },
      });
      setAuthNotice(
        relyingPartyId.endsWith(".ts.net")
          ? gt`Passkey saved. Use Test passkey to check it.`
          : gt`Passkey saved for this address only. To use it on every machine, open Tess from her Tailscale address and set it up again there.`,
      );
    });

  const testPasskey = () =>
    act(async () => {
      if (!window.PublicKeyCredential) throw new Error(gt`This browser does not support passkeys.`);
      const challenge = await post("/api/tess/entity/auth/challenge", {
        action: "tess-entity-auth-test",
      });
      const relyingPartyId = challenge.relyingPartyId ?? window.location.hostname;
      const credential = (await navigator.credentials.get({
        publicKey: {
          challenge: new TextEncoder().encode(challenge.nonce),
          rpId: relyingPartyId,
          userVerification: "required",
        },
      })) as PublicKeyCredential | null;
      if (credential === null) throw new Error(gt`Passkey check was cancelled.`);
      const response = credential.response as AuthenticatorAssertionResponse;
      const verified = (await post("/api/tess/entity/auth/verify", {
        challengeId: challenge.challengeId,
        method: "passkey",
        relyingPartyId,
        passkeyAssertion: {
          credentialId: credential.id,
          clientDataJSON: base64(response.clientDataJSON),
          authenticatorData: base64(response.authenticatorData),
          signature: base64(response.signature),
        },
      })) as { approved?: boolean; refusal?: string | null };
      if (verified.approved !== true) {
        throw new Error(verified.refusal ?? gt`The passkey was not approved.`);
      }
      setAuthNotice(gt`Passkey works.`);
    });

  const pairNode = (node: TessEntityTailscaleNode) =>
    act(async () => {
      const pairingCode = pairingCodes[node.nodeId]?.trim();
      try {
        await post("/api/tess/entity/tailscale/pair", {
          nodeId: node.nodeId,
          consent: true,
          ...(pairingCode ? { pairingCode } : {}),
        });
        setPairingCodes((current) => ({ ...current, [node.nodeId]: "" }));
        setPairingNotices((current) => {
          const next = { ...current };
          delete next[node.nodeId];
          return next;
        });
      } catch (cause) {
        const payload = (
          cause as {
            payload?: {
              error?: string;
              message?: string;
              install?: { message?: string; downloadUrl?: string };
            };
          }
        ).payload;
        if (payload?.error === "pairing_code_required") {
          setPairingNotices((current) => ({
            ...current,
            [node.nodeId]: {
              kind: "code",
              message:
                payload.message ??
                gt`On the other computer, open Settings, then Connections, and copy its pairing code.`,
            },
          }));
          return;
        }
        if (payload?.error === "tess_not_running") {
          setPairingNotices((current) => ({
            ...current,
            [node.nodeId]: {
              kind: "install",
              message:
                payload.install?.message ??
                gt`Tess isn't running on that computer. Install and open Tess there, then try again.`,
              ...(payload.install?.downloadUrl !== undefined
                ? { downloadUrl: payload.install.downloadUrl }
                : {}),
            },
          }));
          return;
        }
        throw cause;
      }
    });

  const setHostApproval = (host: TessEntityHost, approved: boolean) =>
    act(() =>
      post(`/api/tess/entity/host/${approved ? "approve" : "unapprove"}`, { hostId: host.hostId }),
    );

  const knownNodeIds = new Set(hosts.map((host) => host.tailscaleNodeId).filter(Boolean));
  const failoverCandidates = hosts.filter(
    (host) => host.voter !== false && tessEntityMachineReady(host.machineSetup),
  );
  const failoverHostId = status?.policy?.failoverHostId ?? null;
  const failoverHost =
    failoverHostId === null ? undefined : hosts.find((host) => host.hostId === failoverHostId);
  const capabilityLabels: Record<keyof TessEntityHost["capabilities"], string> = {
    microphone: gt`Microphone`,
    camera: gt`Camera`,
    screen: gt`Screen`,
    touchId: gt`Touch ID`,
    localModels: gt`Local models`,
    foregroundComputerControl: gt`Computer control`,
    backgroundWorkspace: gt`Hidden workspace`,
    visibleBrowser: gt`Your browser`,
    headlessBrowser: gt`Private browser`,
    workers: gt`Coding agents`,
  };
  const installStateLabels: Record<NonNullable<TessEntityHost["installState"]>, string> = {
    unknown: gt`Status unknown`,
    not_installed: gt`Tess not installed`,
    install_offered: gt`Install offered`,
    installed: gt`Tess installed`,
    paired: gt`Paired`,
    excluded: gt`Excluded`,
  };
  const platformLabels: Record<TessEntityHostPlatform, string> = {
    macos: gt`Mac`,
    windows: gt`Windows computer`,
    linux: gt`Linux machine`,
    server: gt`Server`,
    box: gt`Cloud box`,
    phone_or_tablet: gt`Phone or tablet`,
    unknown: gt`Computer`,
  };
  const auditEventLabels: Record<string, string> = {
    device_key_enrolled: gt`Computer registered`,
    pairing_requested: gt`Pairing requested`,
    pairing_rejected: gt`Pairing refused`,
    peer_link_created: gt`Computers linked`,
    reverse_pairing_rejected: gt`Pairing refused from the other side`,
    reverse_peer_link_created: gt`Link confirmed by the other computer`,
    pairing_completed: gt`Pairing finished`,
  };
  const setupStepLabels: Record<string, string> = {
    home: gt`Set up Tess's own space`,
  };
  const machineNameLabels = {
    mac: platformLabels.macos,
    windows: platformLabels.windows,
    linux: platformLabels.linux,
    server: platformLabels.server,
    box: platformLabels.box,
    phone: platformLabels.phone_or_tablet,
    fallback: platformLabels.unknown,
  };
  const hostName = (host: TessEntityHost) => friendlyMachineName(host, nodes, machineNameLabels);
  const capabilityNames = (host: TessEntityHost) =>
    (Object.keys(capabilityLabels) as Array<keyof typeof capabilityLabels>)
      .filter((name) => host.capabilities[name])
      .map((name) => capabilityLabels[name])
      .join(", ");
  const yesNo = (ok: boolean) =>
    ok ? (
      <CheckIcon aria-label={gt`Yes`} className="inline size-3.5 text-success" />
    ) : (
      <XIcon aria-label={gt`No`} className="inline size-3.5 text-destructive" />
    );

  return (
    <SettingsPageContainer>
      <div className="flex items-center justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold">
            <T>Machines</T>
          </h1>
          <p className="text-sm text-muted-foreground">
            <T>Choose which computers Tess can live on, and how she moves between them.</T>
          </p>
        </div>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => void act(refresh)}>
          <RefreshCwIcon className="size-3.5" /> <T>Refresh</T>
        </Button>
      </div>
      {error ? (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm">
          {plainErrorMessage(error) ?? gt`Something went wrong. Try again.`}
        </div>
      ) : null}

      {status?.heartbeatError ? (
        <div
          role="status"
          className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm"
        >
          {gt`Tess couldn't sync across your machines. She'll try again.`}
        </div>
      ) : null}

      <SettingsSection
        title={gt`Your machines`}
        description={gt`Tess lives on one machine at a time. Pin her to keep her on one.`}
      >
        {hosts.length === 0 ? (
          <SettingsRow
            title={gt`No machines yet`}
            description={gt`Pair a computer from the Tailscale list below to let Tess move there.`}
          />
        ) : null}
        {hosts.map((host) => {
          const active = status?.activeHostId === host.hostId;
          const pinned = status?.pin.hostId === host.hostId;
          const ready = tessEntityMachineReady(host.machineSetup);
          const abilities = capabilityNames(host);
          const setupLabel = ready
            ? gt`Ready for Tess`
            : host.machineSetup?.state === "setting_up"
              ? gt`Setting up`
              : host.machineSetup?.state === "setup_failed"
                ? gt`Setup failed`
                : gt`Not set up`;
          return (
            <div key={host.hostId} className="space-y-3 px-3 py-3 sm:px-4">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-medium">{hostName(host)}</span>
                {active ? (
                  <Badge variant="success" size="sm">
                    <T>Tess is here</T>
                  </Badge>
                ) : null}
                {pinned ? (
                  <Badge variant="secondary" size="sm">
                    <T>Pinned</T>
                  </Badge>
                ) : null}
                <Badge variant={host.reachable ? "outline" : "warning"} size="sm">
                  {host.reachable ? gt`Online` : gt`Offline`}
                </Badge>
                <Badge
                  variant={
                    ready
                      ? "success"
                      : host.machineSetup?.state === "setup_failed"
                        ? "error"
                        : "outline"
                  }
                  size="sm"
                >
                  {setupLabel}
                </Badge>
              </div>
              <p className="text-xs text-muted-foreground">
                {abilities ? gt`Can use: ${{ abilities }}` : gt`No special abilities`}
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <span className="flex items-center gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    aria-describedby={moveReadinessId}
                    disabled={busy || active || !host.reachable || !ready}
                    onClick={() =>
                      void act(() => post("/api/tess/entity/move", { targetHostId: host.hostId }))
                    }
                  >
                    {status?.localHostId === host.hostId ? (
                      <T>Bring Tess back here</T>
                    ) : (
                      <T>Move here</T>
                    )}
                  </Button>
                  <Badge variant="warning" size="sm" aria-hidden="true">
                    {notReadyYet}
                  </Badge>
                </span>
                {host.machineSetup?.approved === true ? (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => void setHostApproval(host, false)}
                  >
                    <T>Stop using</T>
                  </Button>
                ) : (
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={busy || (!host.reachable && status?.localHostId !== host.hostId)}
                    onClick={() => void setHostApproval(host, true)}
                  >
                    <T>Approve and set up</T>
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() =>
                    void act(() =>
                      post("/api/tess/entity/pin", { hostId: pinned ? null : host.hostId }),
                    )
                  }
                >
                  {pinned ? <T>Unpin</T> : <T>Pin here</T>}
                </Button>
              </div>
              {host.machineSetup?.detail && !ready ? (
                <p className="text-xs text-muted-foreground">
                  <T>Setup isn't finished. Details has the reason.</T>
                </p>
              ) : null}
              <details className="group text-xs text-muted-foreground">
                <summary className="cursor-pointer select-none outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
                  <T>Details</T>
                </summary>
                <div className="mt-2 space-y-2 rounded-lg bg-muted/40 p-3">
                  {host.machineSetup?.detail ? <p>{host.machineSetup.detail}</p> : null}
                  <div className="flex flex-wrap gap-x-4 gap-y-1">
                    <span>
                      <T>Processor</T>:{" "}
                      {host.resources ? `${host.resources.cpuPercent.toFixed(0)}%` : gt`unknown`}
                    </span>
                    <span>
                      <T>Memory</T>:{" "}
                      {host.resources ? `${host.resources.memoryPercent.toFixed(0)}%` : gt`unknown`}
                    </span>
                    <span>
                      {host.platform ? platformLabels[host.platform] : platformLabels.unknown}
                    </span>
                    <span>{installStateLabels[host.installState ?? "paired"]}</span>
                    <span>
                      {host.voter === false
                        ? gt`Doesn't take part in backup decisions`
                        : gt`Takes part in backup decisions`}
                    </span>
                    {host.lastSeenAt ? (
                      <span>{gt`Last seen ${{ time: formatWhen(host.lastSeenAt) }}`}</span>
                    ) : null}
                  </div>
                  <div className="flex flex-wrap gap-x-4 gap-y-1">
                    <span>
                      <T>Tess installed</T> {yesNo(host.machineSetup?.installed === true)}
                    </span>
                    <span>
                      <T>Up to date</T> {yesNo(host.machineSetup?.versionCompatible === true)}
                    </span>
                    <span>
                      <T>Workspace ready</T> {yesNo(host.machineSetup?.homeCreated === true)}
                    </span>
                  </div>
                  <div>
                    <T>Local models</T>:{" "}
                    {host.machineSetup
                      ? host.machineSetup.models
                          .filter((model) => model.installed)
                          .map((model) => model.label)
                          .join(", ") || gt`none`
                      : gt`unknown`}
                  </div>
                  <div>
                    <T>Voices</T>:{" "}
                    {host.machineSetup
                      ? host.machineSetup.ttsTiers
                          .map(
                            (tier) => `${tier.label} (${tier.ready ? gt`ready` : gt`not ready`})`,
                          )
                          .join(", ") || gt`unknown`
                      : gt`unknown`}
                  </div>
                  {host.machineSetup?.steps.some((step) => step.state !== "pending") ? (
                    <div className="grid gap-1 md:grid-cols-2">
                      {host.machineSetup.steps.map((step) => (
                        <div key={step.id} className="flex items-center gap-2">
                          {step.state === "completed" ? (
                            <CheckIcon aria-hidden className="size-3.5 text-success" />
                          ) : step.state === "failed" ? (
                            <XIcon aria-hidden className="size-3.5 text-destructive" />
                          ) : (
                            <MinusIcon aria-hidden className="size-3.5" />
                          )}
                          <span>{setupStepLabels[step.id] ?? step.label}</span>
                        </div>
                      ))}
                    </div>
                  ) : null}
                </div>
              </details>
            </div>
          );
        })}
      </SettingsSection>

      <SettingsSection
        title={gt`Moving between machines`}
        description={gt`Tess never moves while she's replying, and a pinned machine always wins.`}
      >
        <SettingsRow
          title={gt`Move away from busy computers automatically`}
          control={
            <span className="flex items-center gap-2">
              <Badge variant="warning" size="sm" id={moveReadinessId}>
                {notReadyYet}
              </Badge>
              <Switch
                aria-label={gt`Move away from busy computers automatically`}
                aria-describedby={moveReadinessId}
                checked={status?.policy?.autoMoveEnabled ?? true}
                disabled={busy || status === null}
                onCheckedChange={(checked) =>
                  void act(() => post("/api/tess/entity/policy", { autoMoveEnabled: checked }))
                }
              />
            </span>
          }
        />
        <SettingsRow
          title={gt`Hold off shutdown while Tess is busy`}
          description={gt`Your computer is asked to wait while Tess finishes moving. If it shuts down anyway, she saves her place first.`}
          control={
            <Switch
              aria-label={gt`Hold off shutdown while Tess is busy`}
              checked={status?.policy?.shutdownGuardEnabled ?? true}
              disabled={busy || status === null}
              onCheckedChange={(checked) =>
                void act(() => post("/api/tess/entity/policy", { shutdownGuardEnabled: checked }))
              }
            />
          }
        />
        <SettingsRow
          title={<label htmlFor="tess-failover-box">{gt`Always-on machine`}</label>}
          description={
            <>
              {status?.leaseRule === "preferred"
                ? gt`With two machines, this one can save Tess's data on its own. The other needs its agreement.`
                : status?.leaseRule === "confirming_preferred"
                  ? gt`Both machines must agree before this one can save Tess's data on its own.`
                  : gt`Most of your machines must agree before one can save Tess's data. This one gets each update first.`}
              {failoverHost === undefined ? null : (
                <>
                  {" "}
                  {failoverHost.lastStateSyncAt
                    ? gt`Last synced ${{ time: formatWhen(failoverHost.lastStateSyncAt) }}.`
                    : gt`Not synced yet.`}
                </>
              )}
            </>
          }
          control={
            <span className="flex flex-wrap items-center gap-2">
              <Badge variant="warning" size="sm" id={failoverReadinessId}>
                {notReadyYet}
              </Badge>
              <select
                id="tess-failover-box"
                aria-describedby={failoverReadinessId}
                className="h-8 min-w-40 rounded-lg border border-input bg-background px-2.5 text-sm"
                value={status?.policy?.failoverHostId ?? ""}
                disabled={busy || status === null}
                onChange={(event) =>
                  void act(() =>
                    post("/api/tess/entity/policy", {
                      failoverHostId: event.target.value === "" ? null : event.target.value,
                    }),
                  )
                }
              >
                <option value="">{gt`None`}</option>
                {failoverCandidates.map((host) => (
                  <option key={host.hostId} value={host.hostId}>
                    {hostName(host)}
                  </option>
                ))}
              </select>
            </span>
          }
        />
      </SettingsSection>

      <SettingsSection
        title={gt`Tailscale`}
        description={gt`Computers on your private network. Pair one so Tess can move there.`}
        headerAction={
          tailscaleConnected === null ? null : tailscaleConnected ? (
            <Badge variant="success" size="sm">
              <T>Connected</T>
            </Badge>
          ) : (
            <span className="flex items-center gap-2">
              <Badge variant="outline" size="sm">
                <T>Not connected</T>
              </Badge>
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() =>
                  void act(async () => {
                    const result = await post("/api/tess/entity/tailscale/connect", {});
                    setTailscaleConnected(result.connected);
                    setNodes(result.nodes);
                  })
                }
              >
                <T>Connect to Tailscale</T>
              </Button>
            </span>
          )
        }
      >
        {nodes.length === 0 ? (
          <SettingsRow
            title={
              tailscaleConnected === false
                ? gt`Tailscale isn't connected`
                : gt`No other computers found`
            }
            description={
              tailscaleConnected === false
                ? gt`Connect Tailscale to see your other computers here.`
                : gt`Turn on Tailscale on your other computers and they'll show up here.`
            }
          />
        ) : null}
        {nodes.map((node) => {
          const paired = knownNodeIds.has(node.nodeId);
          const notice = pairingNotices[node.nodeId];
          return (
            <div key={node.nodeId} className="px-3 py-3 text-sm sm:px-4">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <div className="font-medium">{node.hostName}</div>
                  <div className="text-xs text-muted-foreground">
                    {platformLabels[node.platform]} · {node.online ? gt`Online` : gt`Offline`}
                  </div>
                </div>
                {paired ? (
                  <Badge variant="success" size="sm">
                    <T>Paired</T>
                  </Badge>
                ) : null}
              </div>
              {!paired ? (
                <div className="mt-3 space-y-2 rounded-lg bg-muted/50 p-3 text-xs text-muted-foreground">
                  {!node.online ? (
                    <p>
                      {gt`${{ hostName: node.hostName }} is offline. Turn it on, make sure Tess is installed, then pair it.`}{" "}
                      <a
                        className="underline"
                        href="https://github.com/Flame119052/tess/releases"
                        target="_blank"
                        rel="noreferrer"
                      >
                        <T>Download Tess</T>
                      </a>
                    </p>
                  ) : (
                    <>
                      <p>
                        <T>
                          On that computer, open Tess, then Settings, then Connections, and copy its
                          pairing code. Paste it here.
                        </T>
                      </p>
                      <div className="flex flex-wrap items-center gap-2">
                        <input
                          className="h-8 min-w-52 flex-1 rounded-lg border border-input bg-background px-2.5 text-sm text-foreground"
                          value={pairingCodes[node.nodeId] ?? ""}
                          onChange={(event) =>
                            setPairingCodes((current) => ({
                              ...current,
                              [node.nodeId]: event.target.value,
                            }))
                          }
                          placeholder={gt`Pairing code`}
                          aria-label={gt`Pairing code from the other computer`}
                        />
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={busy || !(pairingCodes[node.nodeId] ?? "").trim()}
                          onClick={() => void pairNode(node)}
                        >
                          <T>Pair</T>
                        </Button>
                      </div>
                    </>
                  )}
                  {notice ? (
                    <p>
                      {notice.message}{" "}
                      {notice.downloadUrl ? (
                        <a
                          className="underline"
                          href={notice.downloadUrl}
                          target="_blank"
                          rel="noreferrer"
                        >
                          <T>Download Tess</T>
                        </a>
                      ) : null}
                    </p>
                  ) : null}
                </div>
              ) : null}
            </div>
          );
        })}
      </SettingsSection>

      <TessCallerDevicesSection hosts={hosts} hostName={hostName} />

      <FoldedSettingsSection
        id="tess-pairing-history"
        title={gt`Pairing history`}
        summary={gt`When computers linked to this one`}
      >
        {auditEntries.length === 0 ? (
          <SettingsRow title={gt`Nothing yet`} description={gt`Pairings will be listed here.`} />
        ) : (
          auditEntries
            .slice(-8)
            .reverse()
            .map((entry) => (
              <SettingsRow
                key={`${entry.at}-${entry.event}-${entry.detail}`}
                title={auditEventLabels[entry.event] ?? gt`Pairing activity`}
                description={`${formatWhen(entry.at)} · ${plainAuditDetail(entry.detail)}`}
              />
            ))
        )}
      </FoldedSettingsSection>

      <FoldedSettingsSection
        id="tess-backup-signin"
        title={gt`Backup sign-in`}
        summary={auth?.passkeyRegistered || auth?.passwordConfigured ? gt`Set up` : gt`Not set up`}
      >
        <SettingsRow
          title={gt`Passkey`}
          description={gt`Approve important actions when your usual check isn't available.`}
          control={
            <span className="flex flex-wrap items-center gap-2">
              <Badge variant={auth?.passkeyRegistered ? "success" : "outline"} size="sm">
                {auth?.passkeyRegistered ? gt`Set up` : gt`Not set up`}
              </Badge>
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => void setupPasskey()}
              >
                <T>Set up passkey</T>
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={busy || auth?.passkeyRegistered !== true}
                onClick={() => void testPasskey()}
              >
                <T>Test passkey</T>
              </Button>
            </span>
          }
        />
        <SettingsRow
          title={gt`Backup password`}
          description={gt`At least 12 characters.`}
          control={
            <Badge variant={auth?.passwordConfigured ? "success" : "outline"} size="sm">
              {auth?.passwordConfigured ? gt`Set up` : gt`Not set up`}
            </Badge>
          }
        >
          <div className="mt-3 grid max-w-xl gap-2 pb-2">
            <input
              className="h-9 rounded-lg border border-input bg-background px-3 text-sm"
              type="password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              placeholder={gt`New backup password`}
              aria-label={gt`New backup password`}
            />
            <input
              className="h-9 rounded-lg border border-input bg-background px-3 text-sm"
              value={totpSecret}
              onChange={(event) => setTotpSecret(event.target.value)}
              placeholder={gt`Authenticator app secret (optional)`}
              aria-label={gt`Authenticator app secret (optional)`}
            />
            <div>
              <Button
                size="sm"
                disabled={busy || password.length < 12}
                onClick={() => void setupPassword()}
              >
                <T>Save password</T>
              </Button>
            </div>
          </div>
        </SettingsRow>
        {authNotice ? (
          <p className="px-3 py-3 text-sm sm:px-4" role="status">
            {authNotice}
          </p>
        ) : null}
      </FoldedSettingsSection>
    </SettingsPageContainer>
  );
}
