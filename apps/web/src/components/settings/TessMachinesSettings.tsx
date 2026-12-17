import { SettingsDetails } from "../desk/SettingsDetails";
import { Link } from "@tanstack/react-router";
import { useEffect, useId, useState } from "react";
import { studio } from "../desk/experiment";
import { T, useGT } from "gt-react";
import { RefreshCwIcon } from "lucide-react";

import { tessEntityMachineReady } from "@t3tools/contracts";
import type {
  TessEntityAuditEntry,
  TessEntityAuthStatus,
  TessEntityHost,
  TessEntityStatus,
  TessEntityTailscaleNode,
} from "@t3tools/contracts";

import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { useAtomValue } from "@effect/atom-react";
import { environmentPresentations } from "../../state/presentation";
import { useStableCallback } from "../../hooks/useStableCallback";
import {
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
  SettingsSearchTarget,
} from "./settingsLayout";
import { TessCallerDevicesSection } from "./TessCallerDevicesSection";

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
  const presentationById = useAtomValue(environmentPresentations.presentationsAtom);
  const [status, setStatus] = useState<TessEntityStatus | null>(null);
  const [hosts, setHosts] = useState<TessEntityHost[]>([]);
  const [nodes, setNodes] = useState<TessEntityTailscaleNode[]>([]);
  const [showComputers, setShowComputers] = useState(false);
  const computersId = useId();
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
      setAuthNotice(gt`Fallback password saved on Tess's active machine.`);
    });

  const setupPasskey = () =>
    act(async () => {
      if (!window.PublicKeyCredential) throw new Error("This browser does not support passkeys.");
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
      if (credential === null) throw new Error("Passkey registration was cancelled.");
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
          ? gt`Passkey registered for this tailnet. Test passkey is ready.`
          : gt`Passkey registered for this exact address. To use one passkey across machines, open Tess at her Tailscale machine address and register there.`,
      );
    });

  const testPasskey = () =>
    act(async () => {
      if (!window.PublicKeyCredential) throw new Error("This browser does not support passkeys.");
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
      if (credential === null) throw new Error("Passkey verification was cancelled.");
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
        throw new Error(verified.refusal ?? "The passkey was not approved.");
      }
      setAuthNotice(gt`Passkey verified on Tess's active machine.`);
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
                (studio
                  ? gt`Open Settings → Environments on the other computer, copy its pairing code, and enter it here.`
                  : gt`Open Connections on the other computer, copy its pairing code, and enter it here.`),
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
                gt`Tess is not answering on that computer. Install and start Tess there, then pair again.`,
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
  const choices = studio
    ? nodes
        .filter((node) => !knownNodeIds.has(node.nodeId))
        .sort((a, b) => Number(b.online) - Number(a.online))
    : nodes;
  const failoverCandidates = hosts.filter(
    (host) => host.voter !== false && tessEntityMachineReady(host.machineSetup),
  );
  const failoverHostId = status?.policy?.failoverHostId ?? null;
  const failoverHost =
    failoverHostId === null ? undefined : hosts.find((host) => host.hostId === failoverHostId);
  const capabilityNames = (host: TessEntityHost) =>
    Object.entries(host.capabilities)
      .filter(([, enabled]) => enabled)
      .map(([name]) => name)
      .join(", ");

  const auditList = auditEntries
    .slice(-8)
    .reverse()
    .map((entry) => (
      <div
        key={`${entry.at}-${entry.event}-${entry.detail}`}
        className="rounded-md border p-3 text-sm"
      >
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium">{entry.event.replaceAll("_", " ")}</span>
          <span className="text-xs text-muted-foreground">
            {new Date(entry.at).toLocaleString()}
          </span>
        </div>
        <p className="mt-1 text-xs text-muted-foreground">{entry.detail}</p>
      </div>
    ));

  return (
    <SettingsPageContainer>
      <div
        className={
          studio
            ? "flex flex-wrap items-start justify-between gap-3 px-3 sm:px-4"
            : "flex items-center justify-between gap-3"
        }
      >
        <div className="min-w-0">
          <h1 className={studio ? "sr-only" : "text-lg font-semibold"}>
            <T>Tess machines</T>
          </h1>
          <p className="text-sm text-muted-foreground">
            {studio ? (
              <T>
                Choose where Tess runs. To link computers or share sign-ins, open{" "}
                <Link
                  to="/settings/connections"
                  search={true}
                  className="text-foreground underline underline-offset-2"
                >
                  Environments
                </Link>
                .
              </T>
            ) : (
              <T>Manage where Tess runs, connected machines, and sign-in.</T>
            )}
          </p>
        </div>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => void act(refresh)}>
          <RefreshCwIcon className="size-3.5" /> <T>Refresh</T>
        </Button>
      </div>
      {error ? (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm">
          {error}
        </div>
      ) : null}

      {status?.heartbeatError ? (
        <div
          role="status"
          className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm"
        >
          {gt`Tess could not sync her state. She will retry. ${{ detail: status.heartbeatError }}`}
        </div>
      ) : null}

      <SettingsSection id="tess-machines-automatic" title={gt`Automatic behavior`}>
        {studio ? (
          <SettingsRow
            title={gt`Delay shutdown while Tess is active`}
            description={gt`Asks the computer to wait before shutting down so Tess can hand off her work. The system can still force it.`}
            control={
              <Switch
                checked={status?.policy?.shutdownGuardEnabled ?? true}
                disabled={busy || status === null}
                onCheckedChange={(shutdownGuardEnabled) =>
                  void act(() => post("/api/tess/entity/policy", { shutdownGuardEnabled }))
                }
                aria-label={gt`Delay shutdown while Tess is active`}
              />
            }
          />
        ) : null}
        {studio ? null : (
          <div className="flex flex-wrap gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={status?.policy?.autoMoveEnabled ?? true}
                  disabled={busy || status === null}
                  aria-describedby={moveReadinessId}
                  onChange={(event) =>
                    void act(() =>
                      post("/api/tess/entity/policy", { autoMoveEnabled: event.target.checked }),
                    )
                  }
                />
                <T>Move away from heavily loaded machines automatically</T>
              </label>
              <Badge variant="warning" size="sm" id={moveReadinessId}>
                {notReadyYet}
              </Badge>
            </div>
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={status?.policy?.shutdownGuardEnabled ?? true}
                disabled={busy || status === null}
                onChange={(event) =>
                  void act(() =>
                    post("/api/tess/entity/policy", { shutdownGuardEnabled: event.target.checked }),
                  )
                }
              />
              <T>Delay shutdown while Tess is active</T>
            </label>
          </div>
        )}
        <SettingsSearchTarget
          id="tess-machines-backup"
          onFocus={(event) => {
            if (event.target !== event.currentTarget) return;
            const fold = event.currentTarget.querySelector("details");
            if (fold) fold.open = true;
          }}
          className={studio ? "min-w-0 px-3 pb-2 sm:px-4" : undefined}
        >
          <SettingsDetails
            label={
              failoverHost
                ? gt`Automatic moves and backup machine` + " · " + failoverHost.label
                : gt`Automatic moves and backup machine`
            }
          >
            {studio ? (
              <SettingsRow
                title={gt`Move away from heavily loaded machines automatically`}
                control={
                  <Switch
                    checked={status?.policy?.autoMoveEnabled ?? true}
                    disabled={busy || status === null}
                    onCheckedChange={(autoMoveEnabled) =>
                      void act(() => post("/api/tess/entity/policy", { autoMoveEnabled }))
                    }
                    aria-label={gt`Move away from heavily loaded machines automatically`}
                  />
                }
              />
            ) : null}
            <div className="mt-4 max-w-xl">
              <div className="flex flex-wrap items-center gap-2">
                <label className="text-sm font-medium" htmlFor="tess-failover-box">
                  {studio ? gt`Backup machine` : gt`Always-on failover box`}
                </label>
                {studio ? null : (
                  <Badge variant="warning" size="sm" id={failoverReadinessId}>
                    {notReadyYet}
                  </Badge>
                )}
              </div>
              <select
                id="tess-failover-box"
                aria-describedby={studio ? undefined : failoverReadinessId}
                className="mt-1 w-full rounded-md border bg-background px-3 py-2 text-sm"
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
                <option value="">{studio ? gt`None` : gt`No dedicated failover box`}</option>
                {failoverHostId !== null &&
                !failoverCandidates.some((host) => host.hostId === failoverHostId) ? (
                  <option value={failoverHostId} disabled>
                    {failoverHost?.label ?? failoverHostId} · {gt`Unavailable`}
                  </option>
                ) : null}
                {failoverCandidates.map((host) => (
                  <option key={host.hostId} value={host.hostId}>
                    {host.label}
                  </option>
                ))}
              </select>
              <p className="mt-1 text-xs text-muted-foreground">
                {studio && failoverHostId === null
                  ? gt`Choose a machine that stays on. Tess sends it a copy of her state first.`
                  : status?.leaseRule === "preferred"
                    ? gt`With two voting machines, the always-on box can keep writing by itself. The other machine needs its vote to write.`
                    : status?.leaseRule === "confirming_preferred"
                      ? gt`Both machines must confirm the always-on box before it can write by itself.`
                      : gt`A machine needs votes from a majority of the voting machines to write. The always-on box receives its copy first.`}
              </p>
              {failoverHost === undefined ? null : (
                <p className="mt-1 text-xs text-muted-foreground">
                  {failoverHost.lastStateSyncAt
                    ? gt`Last synced ${{ time: new Date(failoverHost.lastStateSyncAt).toLocaleString() }}`
                    : gt`Not synced yet`}
                </p>
              )}
            </div>
            <p className="mt-2 text-xs text-muted-foreground">
              <T>Automatic moves never start while Tess is actively replying. Pins always win.</T>
            </p>
            {studio ? null : (
              <p className="mt-1 text-xs text-muted-foreground">
                <T>
                  Shutdown guarantees: macOS can delay termination and show the Tess handoff prompt,
                  but the user or OS can still force quit. Windows can be asked to wait at
                  query-session-end and shows Tess as the blocking app; Electron cannot provide
                  Tess's custom block reason, and Windows may force the session closed. Linux uses a
                  best-effort inhibitor where the desktop honors it. No operating system guarantees
                  a graceful handoff.
                </T>
              </p>
            )}
          </SettingsDetails>
        </SettingsSearchTarget>
      </SettingsSection>

      <SettingsSection
        id="tess-machines-tailscale"
        title={studio ? gt`Pair a computer` : gt`Tailscale`}
      >
        <div
          className={
            studio
              ? "flex flex-wrap items-center justify-between gap-3 px-3 py-2 text-sm sm:px-4"
              : "mb-3 flex items-center gap-3 text-sm"
          }
        >
          <span className={studio ? "text-muted-foreground" : undefined}>
            {studio ? gt`Tailscale` + " · " : null}
            {studio && tailscaleConnected === null ? (
              gt`Checking connection…`
            ) : tailscaleConnected ? (
              <T>Connected</T>
            ) : (
              <T>Unavailable</T>
            )}
          </span>
          {studio && choices.length > 0 ? (
            <Button
              size="sm"
              variant="outline"
              aria-expanded={showComputers}
              aria-controls={computersId}
              onClick={() => setShowComputers((open) => !open)}
            >
              {showComputers
                ? gt`Hide computers`
                : gt`Show computers (${{ count: choices.length }})`}
            </Button>
          ) : null}
          {tailscaleConnected === false ? (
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
          ) : null}
        </div>
        <div
          id={computersId}
          className={studio ? "divide-y divide-border/60 px-3 sm:px-4" : "space-y-2"}
          hidden={studio && choices.length > 0 && !showComputers}
        >
          {choices.map((node) => {
            const paired = knownNodeIds.has(node.nodeId);
            const notice = pairingNotices[node.nodeId];
            return (
              <div
                key={node.nodeId}
                className={studio ? "pt-3 pb-1 text-sm" : "rounded-md border p-3 text-sm"}
              >
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0 [overflow-wrap:anywhere]">
                    <div className="font-medium">{node.hostName}</div>
                    <div className="text-xs text-muted-foreground">
                      {node.platform} · {node.online ? gt`online` : gt`offline`} ·{" "}
                      {node.addresses[0] ?? gt`no tailnet address`}
                    </div>
                  </div>
                  {paired ? (
                    <span className="text-xs text-muted-foreground">
                      <T>Paired</T>
                    </span>
                  ) : node.online ? (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      onClick={() => void pairNode(node)}
                    >
                      <T>Pair this machine</T>
                    </Button>
                  ) : (
                    <span className="text-xs text-muted-foreground">
                      <T>Offline</T>
                    </span>
                  )}
                </div>
                {!paired ? (
                  <SettingsDetails
                    label={node.online ? gt`Pair with a code` : gt`Set up this machine`}
                  >
                    <div className="mt-3 rounded-md bg-muted/50 p-3 text-xs text-muted-foreground">
                      {!node.online ? (
                        <div className="mb-3 rounded-md border bg-background p-2">
                          <p>
                            {gt`Install Tess on ${{ hostName: node.hostName }}: download Tess on that machine, install and start it there, then return here. Approving a machine installs or updates Tess there and downloads her local models.`}
                          </p>
                          <a
                            className="underline"
                            href="https://github.com/Flame119052/tess/releases"
                            target="_blank"
                            rel="noreferrer"
                          >
                            <T>Download Tess for that machine</T>
                          </a>
                        </div>
                      ) : null}
                      <p>
                        {studio ? (
                          gt`On the other computer, open Settings → Environments or run tess pair, then enter its pairing code here. Both computers confirm the pairing.`
                        ) : (
                          <T>
                            Pairing is confirmed on both machines. On the other computer, open
                            Tess's Connections settings or run `tess pair`, copy the pairing code,
                            and enter it here. Approving a machine installs or updates Tess there
                            and downloads her local models.
                          </T>
                        )}
                      </p>
                      {node.online ? (
                        <div className="mt-2 flex flex-wrap items-center gap-2">
                          <input
                            className="min-w-52 flex-1 rounded-md border bg-background px-2 py-1.5 text-sm text-foreground"
                            value={pairingCodes[node.nodeId] ?? ""}
                            onChange={(event) =>
                              setPairingCodes((current) => ({
                                ...current,
                                [node.nodeId]: event.target.value,
                              }))
                            }
                            placeholder={
                              studio ? gt`Pairing code` : gt`Pairing code from the other machine`
                            }
                            aria-label={gt`Pairing code from the other machine`}
                          />
                          <Button
                            size="sm"
                            variant="secondary"
                            disabled={busy || !(pairingCodes[node.nodeId] ?? "").trim()}
                            onClick={() => void pairNode(node)}
                          >
                            <T>Confirm both sides</T>
                          </Button>
                        </div>
                      ) : null}
                    </div>
                  </SettingsDetails>
                ) : null}
                {!paired && notice ? (
                  <div role="status" className="mt-2 text-xs">
                    <p>{notice.message}</p>
                    {notice.downloadUrl ? (
                      <a
                        className="underline"
                        href={notice.downloadUrl}
                        target="_blank"
                        rel="noreferrer"
                      >
                        <T>Download Tess for that machine</T>
                      </a>
                    ) : null}
                  </div>
                ) : null}
              </div>
            );
          })}
          {choices.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              {studio ? (
                tailscaleConnected !== true ? null : nodes.length > 0 ? (
                  gt`All discovered computers are paired.`
                ) : (
                  gt`No other computers are on your tailnet.`
                )
              ) : (
                <T>No computers were returned by tailscale status.</T>
              )}
            </p>
          ) : null}
        </div>
      </SettingsSection>

      <SettingsSection
        id="tess-machines-hosts"
        title={studio ? gt`Machines Tess can use` : gt`Machines`}
      >
        <div className={studio ? "space-y-2 px-3 sm:px-4" : "space-y-2"}>
          {hosts.map((host) => {
            const active = status?.activeHostId === host.hostId;
            const appConnected =
              host.environmentId != null &&
              presentationById.get(host.environmentId)?.connection.phase === "connected";
            const moveAction = (
              <span className="flex items-center gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  aria-describedby={studio ? undefined : moveReadinessId}
                  disabled={
                    busy || active || !host.reachable || !tessEntityMachineReady(host.machineSetup)
                  }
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
                {studio ? null : (
                  <Badge variant="warning" size="sm" aria-hidden="true">
                    {notReadyYet}
                  </Badge>
                )}
              </span>
            );
            const pinned = status?.pin.hostId === host.hostId;
            return (
              <div key={host.hostId} className="rounded-md border p-3">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{host.label}</span>
                  {active ? (
                    <span className="rounded bg-primary px-1.5 py-0.5 text-xs text-primary-foreground">
                      <T>active</T>
                    </span>
                  ) : null}
                  {pinned ? (
                    <span className="rounded bg-secondary px-1.5 py-0.5 text-xs">
                      <T>pinned</T>
                    </span>
                  ) : null}
                  <span className="text-xs text-muted-foreground">
                    {studio ? (
                      host.reachable ? (
                        gt`online`
                      ) : appConnected ? (
                        gt`App connected · Hosting unavailable`
                      ) : (
                        gt`Hosting unavailable`
                      )
                    ) : (
                      <>
                        {host.kind} · {host.reachable ? "reachable" : "unreachable"} · v
                        {host.stateVersion}
                      </>
                    )}
                  </span>
                  <span className="ms-auto flex flex-wrap items-center gap-2">
                    {studio ? null : moveAction}
                    {host.machineSetup?.approved === true ? (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busy}
                        onClick={() => void setHostApproval(host, false)}
                      >
                        <T>Unapprove</T>
                      </Button>
                    ) : studio && !host.reachable && status?.localHostId !== host.hostId ? (
                      <Link
                        to="/settings/connections"
                        search={true}
                        hash="remote-environments"
                        className="text-sm text-foreground underline underline-offset-2"
                      >
                        {appConnected ? gt`Check links` : gt`Check connection`}
                      </Link>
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
                      {pinned ? <T>Unpin</T> : <T>Pin</T>}
                    </Button>
                  </span>
                </div>
                {studio ? (
                  <div className="mt-2 rounded-md bg-muted/40 p-2 text-xs">
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                      <span className="font-medium">
                        {tessEntityMachineReady(host.machineSetup) ? (
                          <T>Ready for Tess</T>
                        ) : host.machineSetup?.state === "setting_up" ? (
                          <T>Setting up</T>
                        ) : host.machineSetup?.state === "setup_failed" ? (
                          <T>Setup failed</T>
                        ) : (
                          <T>Not approved</T>
                        )}
                      </span>
                    </div>
                    {host.machineSetup?.steps.some((step) => step.state !== "pending") ? (
                      <div className="mt-2 grid gap-1 md:grid-cols-2">
                        {host.machineSetup.steps.map((step) => (
                          <div key={step.id} className="flex items-center gap-2">
                            <span
                              className={
                                step.state === "completed"
                                  ? "text-success"
                                  : step.state === "failed"
                                    ? "text-destructive"
                                    : "text-muted-foreground"
                              }
                            >
                              {step.state === "completed"
                                ? "✓"
                                : step.state === "failed"
                                  ? "×"
                                  : "•"}
                            </span>
                            <span>{step.label}</span>
                          </div>
                        ))}
                      </div>
                    ) : null}
                    {host.machineSetup?.detail ? (
                      <p className="mt-2 text-muted-foreground">{host.machineSetup.detail}</p>
                    ) : null}
                  </div>
                ) : null}
                <SettingsDetails label={gt`Details`}>
                  {studio && !active ? moveAction : null}
                  <div className="mt-2 grid gap-1 text-xs text-muted-foreground md:grid-cols-3">
                    <span>
                      <T>CPU</T>:{" "}
                      {host.resources ? `${host.resources.cpuPercent.toFixed(0)}%` : gt`unknown`}
                    </span>
                    <span>
                      <T>Memory</T>:{" "}
                      {host.resources ? `${host.resources.memoryPercent.toFixed(0)}%` : gt`unknown`}
                    </span>
                    <span>
                      <T>Load</T>: {host.resources ? host.resources.load1.toFixed(2) : gt`unknown`}
                    </span>
                  </div>
                  <div className="mt-1 text-xs text-muted-foreground">
                    {host.installState ?? gt`paired`} · {gt`voter`}{" "}
                    {host.voter === false ? gt`no` : gt`yes`} ·{" "}
                    {capabilityNames(host) || gt`no interactive devices`}
                  </div>
                  <div className="mt-3 rounded-md bg-muted/40 p-2 text-xs">
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                      {studio ? null : (
                        <span className="font-medium">
                          {tessEntityMachineReady(host.machineSetup) ? (
                            <T>Ready for Tess</T>
                          ) : host.machineSetup?.state === "setting_up" ? (
                            <T>Setting up</T>
                          ) : host.machineSetup?.state === "setup_failed" ? (
                            <T>Setup failed</T>
                          ) : (
                            <T>Not approved</T>
                          )}
                        </span>
                      )}
                      <span>
                        <T>Install</T>: {host.machineSetup?.installed ? gt`yes` : gt`no`}
                      </span>
                      <span>
                        <T>Compatible</T>: {host.machineSetup?.versionCompatible ? gt`yes` : gt`no`}
                      </span>
                      <span>
                        <T>Home</T>: {host.machineSetup?.homeCreated ? gt`yes` : gt`no`}
                      </span>
                      <span>
                        <T>Models</T>:{" "}
                        {host.machineSetup
                          ? host.machineSetup.models
                              .filter((model) => model.installed)
                              .map((model) => model.label)
                              .join(", ") || gt`none`
                          : gt`unknown`}
                      </span>
                      <span>
                        <T>TTS tiers</T>:{" "}
                        {host.machineSetup
                          ? host.machineSetup.ttsTiers
                              .map(
                                (tier) =>
                                  `${tier.label}: ${tier.ready ? gt`ready` : gt`not ready`}`,
                              )
                              .join(", ") || gt`unknown`
                          : gt`unknown`}
                      </span>
                    </div>
                    {studio ? null : (
                      <>
                        {host.machineSetup?.steps.some((step) => step.state !== "pending") ? (
                          <div className="mt-2 grid gap-1 md:grid-cols-2">
                            {host.machineSetup.steps.map((step) => (
                              <div key={step.id} className="flex items-center gap-2">
                                <span
                                  className={
                                    step.state === "completed"
                                      ? "text-success"
                                      : step.state === "failed"
                                        ? "text-destructive"
                                        : "text-muted-foreground"
                                  }
                                >
                                  {step.state === "completed"
                                    ? "✓"
                                    : step.state === "failed"
                                      ? "×"
                                      : "•"}
                                </span>
                                <span>{step.label}</span>
                              </div>
                            ))}
                          </div>
                        ) : null}
                        {host.machineSetup?.detail ? (
                          <p className="mt-2 text-muted-foreground">{host.machineSetup.detail}</p>
                        ) : null}
                      </>
                    )}
                  </div>
                </SettingsDetails>
              </div>
            );
          })}
        </div>
      </SettingsSection>

      <TessCallerDevicesSection hosts={hosts} />

      <SettingsSection id="tess-machines-audit" title={gt`Pairing audit`}>
        <p
          className={
            studio
              ? "px-3 text-sm text-muted-foreground sm:px-4"
              : "mb-3 text-sm text-muted-foreground"
          }
        >
          {studio ? (
            gt`Who paired with this machine, when, and which machine keys were exchanged.`
          ) : (
            <T>
              Both machines append pairing and device-key enrollment events locally. This is the
              audit trail for who paired, when, and which machine keys were exchanged.
            </T>
          )}
        </p>
        <div className={studio ? "space-y-2 px-3 sm:px-4" : "space-y-2"}>
          {auditEntries.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              <T>No pairing events have been recorded on this machine yet.</T>
            </p>
          ) : (
            <SettingsDetails
              label={gt`Recent events (${{ count: Math.min(auditEntries.length, 8) }})`}
            >
              {studio ? <div className="space-y-2">{auditList}</div> : auditList}
            </SettingsDetails>
          )}
        </div>
      </SettingsSection>

      <SettingsSection
        id="tess-machines-fallback"
        title={studio ? gt`Passkey and password` : gt`Fallback authentication`}
      >
        <p
          className={
            studio
              ? "px-3 text-sm text-muted-foreground sm:px-4"
              : "mb-3 text-sm text-muted-foreground"
          }
        >
          {auth?.passkeyRegistered ? (
            <T>A passkey is registered.</T>
          ) : (
            <T>No passkey is registered.</T>
          )}{" "}
          {auth?.passwordConfigured ? (
            <T>A password is configured.</T>
          ) : (
            <T>No password is configured.</T>
          )}{" "}
          {auth?.totpEnabled ? <T>TOTP is enabled.</T> : null}
        </p>
        {authNotice ? (
          <p
            role="status"
            className={
              studio
                ? "mx-3 rounded-md border border-primary/30 bg-primary/10 p-3 text-sm sm:mx-4"
                : "mb-3 rounded-md border border-primary/30 bg-primary/10 p-3 text-sm"
            }
          >
            {authNotice}
          </p>
        ) : null}
        <div className={studio ? "grid max-w-xl gap-2 px-3 sm:px-4" : "grid max-w-xl gap-2"}>
          <input
            className="rounded-md border bg-background px-3 py-2 text-sm"
            type="password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            placeholder={gt`Fallback password, at least 12 characters`}
            aria-label={gt`Fallback password, at least 12 characters`}
          />
          <input
            className="rounded-md border bg-background px-3 py-2 text-sm"
            value={totpSecret}
            onChange={(event) => setTotpSecret(event.target.value)}
            placeholder={
              studio
                ? gt`Optional authenticator app secret (TOTP)`
                : gt`Optional TOTP base32 secret`
            }
            aria-label={gt`Optional TOTP base32 secret`}
          />
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              disabled={busy || password.length < 12}
              onClick={() => void setupPassword()}
            >
              <T>Save password fallback</T>
            </Button>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void setupPasskey()}>
              <T>Register passkey</T>
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={busy || auth?.passkeyRegistered !== true}
              onClick={() => void testPasskey()}
            >
              <T>Test passkey</T>
            </Button>
          </div>
        </div>
      </SettingsSection>
    </SettingsPageContainer>
  );
}
