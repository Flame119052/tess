import { useAtomValue } from "@effect/atom-react";
import {
  linkBackBlockLabel,
  linkBatchFailureLabel,
  linkWithMintedCode,
} from "@t3tools/client-runtime/link-batch";
import {
  ANOTHER_ADDRESS,
  type LinkPairingInput,
  linkPairing,
  staleLinkChoices,
  linkRequestFailureMessage,
} from "@t3tools/client-runtime/link-request";
import {
  AuthAccessWriteScope,
  type AuthMcpClientAccess,
  type EnvironmentId,
  type PeerLink,
  type PeerLinkClientPairingResult,
  type PeerLinkCreateInput,
  type PeerLinkLinkPairingInput,
  type PeerLinkSummary,
  peerLinkProviderLoginSync,
} from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { peerLinkHealth, type PeerLinkHealth } from "@t3tools/client-runtime/state/peerLinks";
import { Link } from "@tanstack/react-router";
import * as DateTime from "effect/DateTime";
import { Atom } from "effect/reactivity";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import { PlusIcon } from "lucide-react";
import { T, useGT, useMessages, Var, plural, part } from "gt-react";
import { type ReactNode, useId, useRef, useState } from "react";

import { requestConfirmDialog } from "~/confirmDialog";
import { useEnvironment } from "~/state/environments";
import { mintPairingCodeOn } from "~/state/peerPairingCode";
import {
  peerLinkEnvironment,
  useLinkableMachines,
  useLinkBackOffers,
  useLinkThroughRoutes,
} from "~/state/peerLinks";
import { useEnvironments } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import {
  useEnvironmentScope,
  useEnvironmentScopeDenied,
  usePreparedConnection,
} from "~/state/session";
import { environmentPresentations } from "~/state/presentation";
import { useAtomCommand } from "~/state/use-atom-command";
import { accessConfig } from "../auth/ConnectAgentSurface";
import { ConnectionStatusDot } from "../ConnectionStatusDot";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  DialogTrigger,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { ITEM_ROW_CLASSNAME, ITEM_ROW_INNER_CLASSNAME } from "./itemRows";
import { LinkAccessPicker } from "./LinkAccessPicker";
import { LinkAddressWarning, LinkMachineSelect, LinkPairingWait } from "./LinkMachineSelect";
import { LinkSeveralEnvironmentsAction } from "./LinkSeveralEnvironments";
import { useHomeLinkPolicy } from "./EnvironmentsHomeMapSettings";
import {
  homeLinkBackAllowed,
  homeLinkSourceAllowed,
  homeProviderSyncAllowed,
  type HomeLinkPolicy,
} from "./environmentsHomeMap.logic";
import { sharingReceipt } from "./ProviderSignInRoutes";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useLiveRefresh } from "../../hooks/useLiveRefresh";
import { m as resolveMessage } from "../../i18n/messages";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useSearchableSetting } from "./settingsSearch";

// Console log labels for the atom commands.
const UNLINK_COMMAND_LABEL = "unlink environment";
const LINK_COMMAND_LABEL = "link environment";

const failureToast = (title: string, description: string, fullDescription?: boolean) =>
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title,
      description,
      ...(fullDescription ? { data: { fullDescription } } : {}),
    }),
  );

// A PeerLinkError is the linking server's advice, such as how to turn linking on at the peer:
// it is shown whole, since the part a user needs to act on can come last.
const linkFailureToast = (title: string, failure: unknown) =>
  failureToast(
    title,
    String(failure),
    typeof failure === "object" &&
      failure !== null &&
      "_tag" in failure &&
      failure._tag === "PeerLinkError",
  );

export function LinkedEnvironmentsSettings({
  environmentId,
  environmentLabel,
  isSearchTarget,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string | null;
  readonly isSearchTarget: boolean;
}) {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const links = useEnvironmentQuery(
    peerLinkEnvironment.list({ environmentId, input: {} }),
    useMessages(),
  );
  // Links made outside this client bump nothing the shared list reads, so showing the panel
  // asks again. Listing probes every linked environment, too costly for a timer nobody asked for.
  // A list still loading counts as read now, so the next return to the window asks again.
  useLiveRefresh(
    () => {
      if (!links.isPending) links.refresh();
    },
    {
      key: `linked-environments:${environmentId}`,
      intervalMs: null,
      refreshOnShow: true,
    },
  );
  const canLink = useAtomValue(peerLinkEnvironment.link.permissionAtom(environmentId));
  // In home mode a worker only receives links: its own list stays, to read and forget.
  const startsLinks = homeLinkSourceAllowed(useHomeLinkPolicy(), environmentId);
  const search = searchableSetting("linked-environments");
  // A batch needs at least two other machines this app has saved.
  const otherMachines = useEnvironments().environments.length - 1;
  return (
    <SettingsSection
      {...(isSearchTarget ? { id: search.id } : {})}
      title={environmentLabel === null ? search.title : `${search.title} · ${environmentLabel}`}
      headerAction={
        canLink && startsLinks ? (
          <div className="flex items-center gap-2">
            {otherMachines > 1 ? (
              <LinkSeveralEnvironmentsAction environmentId={environmentId} />
            ) : null}
            <LinkEnvironmentAction environmentId={environmentId} />
          </div>
        ) : null
      }
    >
      {links.error ? (
        <SettingsRow title={gt`Could not load linked environments`} description={links.error} />
      ) : !links.data ? (
        <SettingsRow title={gt`Loading linked environments…`} role="status" />
      ) : links.data.links.length === 0 ? (
        <SettingsRow
          title={gt`No linked environments`}
          description={gt`Link another machine running Tess, such as a VPS, so agents here can launch and drive threads there.`}
        />
      ) : (
        links.data.links.map((link) => (
          <LinkedEnvironmentRow
            key={link.environmentId}
            environmentId={environmentId}
            link={link}
            refreshing={links.isPending}
          />
        ))
      )}
    </SettingsSection>
  );
}

function LinkedEnvironmentRow({
  environmentId,
  link,
  refreshing,
}: {
  readonly environmentId: EnvironmentId;
  readonly link: PeerLinkSummary;
  readonly refreshing: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const nowMinute = useNowMinute();
  const health = peerLinkHealth(link, DateTime.makeUnsafe(nowMinute));
  const canUnlink = useAtomValue(peerLinkEnvironment.unlink.permissionAtom(environmentId));
  const canSetLoginSync = useAtomValue(
    peerLinkEnvironment.setProviderLoginSync.permissionAtom(environmentId),
  );
  const setLoginSync = useAtomCommand(peerLinkEnvironment.setProviderLoginSync, {
    label: "set provider login sync for a linked machine",
  });
  const policy = useHomeLinkPolicy();
  const { busy, forget } = useForgetPeerLink(environmentId, link);
  const status = peerLinkStatusText(health, gt, link);
  const sendsLogins = peerLinkProviderLoginSync(link);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const canEnable =
    policy === null &&
    link.access === "full-access" &&
    link.relinkRequired !== true &&
    health.kind === "reachable";
  const changeSharing = async (enabled: boolean) => {
    if (
      savingRef.current ||
      refreshing ||
      busy ||
      !canSetLoginSync ||
      enabled === sendsLogins ||
      (enabled && !canEnable) ||
      !homeProviderSyncAllowed(policy, environmentId, enabled)
    ) {
      return;
    }
    savingRef.current = true;
    setSaving(true);
    const input = { environmentId: link.environmentId, enabled, expectedLinkedAt: link.linkedAt };
    const result = await setLoginSync({ environmentId, input }).finally(() => {
      savingRef.current = false;
      setSaving(false);
    });
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        linkFailureToast(gt`Could not update provider sign-ins`, squashAtomCommandFailure(result));
      }
    } else if (enabled) {
      const { providersSynced, providersDeclined } = result.value;
      toastManager.add({
        type:
          providersSynced && !providersDeclined && !result.value.providersPending
            ? "success"
            : "info",
        title: sharingReceipt(gt, link.label, result.value),
      });
    }
  };
  return (
    <div className={ITEM_ROW_CLASSNAME}>
      <div className={ITEM_ROW_INNER_CLASSNAME}>
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex min-h-5 items-center gap-1.5">
            <ConnectionStatusDot
              tooltipText={status}
              dotClassName={
                health.kind === "reachable"
                  ? health.expiresInDays === null
                    ? "bg-success"
                    : "bg-warning"
                  : health.kind === "expired" || health.kind === "failing"
                    ? "bg-destructive"
                    : health.kind === "slow"
                      ? "bg-warning"
                      : "bg-muted-foreground/30"
              }
              pingClassName={null}
            />
            <h3 className="text-sm font-medium text-foreground">{link.label}</h3>
          </div>
          <p className="text-xs text-muted-foreground">
            {m(accessConfig[link.access].label)} · {status}
            {link.autoLinkedViaLabel
              ? gt` · Linked automatically via ${{ label: link.autoLinkedViaLabel }}`
              : null}
          </p>
          <p className="truncate text-xs text-muted-foreground/80">{link.urls.join(", ")}</p>
          {sendsLogins || (policy === null && link.access === "full-access") ? (
            <div className="flex items-center gap-2 pt-1">
              <Switch
                checked={sendsLogins}
                disabled={
                  refreshing || busy || saving || !canSetLoginSync || (!sendsLogins && !canEnable)
                }
                onCheckedChange={(checked) => void changeSharing(Boolean(checked))}
                aria-busy={saving}
                aria-label={gt`Send provider sign-ins to ${{ label: link.label }}`}
              />
              <span className="text-xs font-medium text-foreground">
                {saving ? gt`Saving…` : gt`Send provider sign-ins here`}
              </span>
            </div>
          ) : policy !== null && link.access === "full-access" ? (
            <Button
              size="xs"
              variant="link"
              render={<Link to="/settings/connections" hash="provider-sign-ins" />}
            >
              {gt`Provider sign-ins`}
            </Button>
          ) : null}
        </div>
        <div className="flex w-full shrink-0 items-center gap-2 sm:w-auto sm:justify-end">
          {health.kind === "expired" ? (
            <ReconnectEnvironmentAction
              environmentId={environmentId}
              link={link}
              disabled={refreshing || busy || saving}
            />
          ) : null}
          {canUnlink ? (
            <Button
              size="xs"
              variant="destructive-outline"
              disabled={busy || saving}
              onClick={() => void forget()}
            >
              {busy ? gt`Forgetting…` : gt`Forget`}
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

export function ReconnectEnvironmentAction({
  environmentId,
  link,
  disabled = false,
}: {
  readonly environmentId: EnvironmentId;
  readonly link: PeerLink;
  readonly disabled?: boolean;
}) {
  const gt = useGT();
  const [renewing, setRenewing] = useState<PeerLink | null>(null);
  const canLink = useAtomValue(peerLinkEnvironment.link.permissionAtom(environmentId));
  const policy = useHomeLinkPolicy();
  if (!homeLinkSourceAllowed(policy, environmentId)) {
    return (
      <span className="text-xs text-muted-foreground">{gt`Only home machines start agent links.`}</span>
    );
  }
  if (!canLink || link.urls.length === 0) {
    return (
      <span className="text-xs text-muted-foreground">
        {canLink ? gt`Check this connection` : gt`Limited permissions`}
      </span>
    );
  }
  return (
    <>
      <Button size="xs" variant="outline" disabled={disabled} onClick={() => setRenewing(link)}>
        {gt`Reconnect`}
      </Button>
      {renewing !== null && renewing.environmentId === link.environmentId ? (
        <LinkEnvironmentDialog
          environmentId={environmentId}
          reconnect={renewing}
          open
          onOpenChange={(open) => {
            if (!open) setRenewing(null);
          }}
        />
      ) : null}
    </>
  );
}

export function LinkEnvironmentAction({
  environmentId,
  signInTarget,
  disabled = false,
}: {
  readonly environmentId: EnvironmentId;
  readonly signInTarget?: EnvironmentId;
  readonly disabled?: boolean;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const canLink = useAtomValue(peerLinkEnvironment.link.permissionAtom(environmentId));
  if (!canLink)
    return <span className="text-xs text-muted-foreground">{gt`Limited permissions`}</span>;
  return (
    <LinkEnvironmentDialog
      environmentId={environmentId}
      open={open}
      onOpenChange={setOpen}
      {...(signInTarget ? { prefill: { choice: signInTarget, forSignIns: true } } : {})}
      trigger={
        <DialogTrigger
          render={
            <Button size="xs" variant="default" disabled={disabled}>
              <PlusIcon className="size-3" />
              {gt({ context: "verb, links an environment" })`Link`}
            </Button>
          }
        />
      }
    />
  );
}

/** What the link dialog opens with when something other than its own button opened it. */
export interface LinkEnvironmentPrefill {
  readonly forSignIns?: boolean;
  /** The machine to link to, by environment id, or `ANOTHER_ADDRESS` with `address`. */
  readonly choice: string | null;
  readonly address?: string;
  /** With `address`: more addresses for the same machine, used while `address` is left as is. */
  readonly alternateAddresses?: ReadonlyArray<string>;
  /** The addresses are the linking machine's own saved ones: a code got through a link uses them. */
  readonly saved?: boolean;
  /** With `address`: the machine that must answer there, while the address is left as is. */
  readonly expected?: { readonly environmentId: EnvironmentId; readonly label: string };
  /**
   * With `address`: the machine there, and one of this app's that links to it at full access and
   * so can get the pairing code from it.
   */
  readonly through?: {
    readonly viaEnvironmentId: EnvironmentId;
    readonly environmentId: EnvironmentId;
    readonly label: string;
  };
}

/**
 * The one link flow. When this client is connected to the picked machine and may create pairing
 * links there, it mints the code itself; otherwise it asks for one.
 */
export type LinkableMachine = ReturnType<typeof useLinkableMachines>[number];
export type LinkThroughRoutes = ReturnType<typeof useLinkThroughRoutes>;
export type LinkBackOffers = ReturnType<typeof useLinkBackOffers>;

/** The dialog's writes, wired by the production wrapper below. */
export interface LinkEnvironmentActions {
  readonly link: (value: {
    readonly environmentId: EnvironmentId;
    readonly input: PeerLinkCreateInput;
  }) => Promise<AtomCommandResult<PeerLink, unknown>>;
  readonly linkOnTarget: (value: {
    readonly environmentId: EnvironmentId;
    readonly input: PeerLinkCreateInput;
  }) => Promise<AtomCommandResult<PeerLink, unknown>>;
  readonly pairThrough: (value: {
    readonly environmentId: EnvironmentId;
    readonly input: PeerLinkLinkPairingInput;
  }) => Promise<AtomCommandResult<PeerLinkClientPairingResult, unknown>>;
}

const NO_VIA_LABEL_ATOM = Atom.make<string | null>(null).pipe(
  Atom.withLabel("link-dialog:via-label:none"),
);

const viaLabelAtomFamily = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(environmentPresentations.presentationAtom(environmentId))?.entry.target.label ?? null,
  ).pipe(Atom.withLabel(`link-dialog:via-label:${environmentId}`)),
);

export interface LinkEnvironmentDialogViewProps {
  readonly environmentId: EnvironmentId;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly trigger?: ReactNode;
  readonly prefill?: LinkEnvironmentPrefill;
  readonly reconnect?: PeerLink;
  readonly canLink: boolean;
  readonly source: { readonly label: string } | null;
  readonly saved: ReadonlyArray<LinkableMachine>;
  readonly routes: LinkThroughRoutes;
  readonly linkBack: LinkBackOffers;
  readonly policy: HomeLinkPolicy;
  readonly viaLabelAtom: (viaEnvironmentId: EnvironmentId | null) => Atom.Atom<string | null>;
  readonly pairLinkPermissionAtom: typeof peerLinkEnvironment.pairLink.permissionAtom;
  readonly actions: LinkEnvironmentActions;
}

export function LinkEnvironmentDialogView({
  environmentId,
  open,
  onOpenChange,
  trigger = null,
  prefill,
  reconnect,
  canLink,
  source,
  saved,
  routes,
  linkBack,
  policy,
  viaLabelAtom,
  pairLinkPermissionAtom,
  actions,
}: LinkEnvironmentDialogViewProps) {
  const gt = useGT();
  const m = useMessages();
  const setOpen = onOpenChange;
  // Machines this app has no entry for are still pickable when one of its environments links
  // to them at full access.
  const machines = [
    ...saved,
    ...[...routes.values()]
      .filter((route) => saved.every((machine) => machine.environmentId !== route.environmentId))
      .map((route) => ({
        environmentId: route.environmentId,
        label: route.label,
        machine: "server" as const,
        connected: false,
        connectOnly: false,
        linked: false,
        saved: null,
        urls: route.urls,
      })),
  ];
  // Null until the user picks; with no other machines known, only an address is left.
  const [choice, setChoice] = useState<string | null>(prefill?.choice ?? null);
  const [address, setAddress] = useState(prefill?.address ?? "");
  // Kept with the target it was pasted for, so it never goes to another machine or address.
  const [pasted, setPasted] = useState({ key: "", code: "" });
  // The target the user chose to paste a code for while this app could not create one.
  const [manualFor, setManualFor] = useState<string | null>(null);
  const [pickedAccess, setAccess] = useState<AuthMcpClientAccess>("approval-required");
  const access = reconnect?.access ?? pickedAccess;
  const [busy, setBusy] = useState(false);
  // Machines whose minting already failed, so the dialog asks for a code instead.
  const [mintFailed, setMintFailed] = useState<ReadonlySet<EnvironmentId>>(new Set());
  // Enter then a click can both run before a re-render; this guard is synchronous.
  const inFlight = useRef(false);
  const formId = useId();
  const { link, linkOnTarget, pairThrough } = actions;
  // Machines that would not give a code through a link, so the dialog asks for one instead.
  const [renewalFailed, setRenewalFailed] = useState(false);
  const [throughFailed, setThroughFailed] = useState<ReadonlySet<EnvironmentId>>(new Set());
  const [alsoLinkBack, setAlsoLinkBack] = useState(false);
  const selected =
    reconnect?.environmentId ?? choice ?? (machines.length === 0 ? ANOTHER_ADDRESS : null);
  // Only for the machine the dialog opened for: another choice or address is another machine.
  const prefilledAddress =
    selected === ANOTHER_ADDRESS && address.trim() === (prefill?.address ?? "").trim();
  const prefilledThrough = prefilledAddress ? (prefill?.through ?? null) : null;
  const prefilledExpected = prefilledAddress ? (prefill?.expected ?? null) : null;
  const picked = machines.find((candidate) => candidate.environmentId === selected) ?? null;
  const machine =
    reconnect === undefined
      ? picked
      : {
          environmentId: reconnect.environmentId,
          label: reconnect.label,
          urls: reconnect.urls,
          machine: picked?.machine ?? ("server" as const),
          connected: picked?.connected ?? false,
          saved: picked?.saved ?? null,
          linked: false,
        };
  const targetId = machine?.environmentId ?? null;
  const prepared = usePreparedConnection(targetId);
  const mayMint = useEnvironmentScope(targetId, AuthAccessWriteScope);
  const mintDenied = useEnvironmentScopeDenied(targetId, AuthAccessWriteScope);
  // A picked machine that left the list has no address here either.
  const needsAddress = selected !== null && (machine === null || machine.urls.length === 0);
  const targetKey = `${selected ?? ""}\n${needsAddress ? address.trim() : ""}`;
  const pairingCode = pasted.key === targetKey ? pasted.code : "";
  const failedHere = targetId !== null && mintFailed.has(targetId);
  const pairingInput = {
    machine: machine ?? undefined,
    needsAddress,
    prepared: Option.isSome(prepared),
    access: mayMint ? "granted" : mintDenied ? "denied" : "pending",
    mintFailed: failedHere,
    pasted: pairingCode.trim().length > 0,
    pasteChosen: manualFor === targetKey,
  } satisfies LinkPairingInput;
  const pairing = linkPairing(pairingInput);
  // Dropped during render, keyed off the machine's own state rather than the form shown.
  const stale = staleLinkChoices(pairingInput);
  if (stale.mintFailed) {
    setMintFailed((failed) => new Set([...failed].filter((id) => id !== targetId)));
  }
  if (stale.pasteChosen) setManualFor(null);
  const canMint = pairing.kind === "mint";
  // Minting with this client's own session there comes first: it needs no third machine. A pasted
  // code wins over a route, even one that shows up after the paste.
  const throughCandidate = pairingInput.pasted
    ? null
    : (prefilledThrough ?? (targetId === null || canMint ? null : (routes.get(targetId) ?? null)));
  const viaLabel = useAtomValue(viaLabelAtom(throughCandidate?.viaEnvironmentId ?? null));
  const via = viaLabel === null ? null : { label: viaLabel };
  // The environment holding the link refuses a level this client's session there does not hold.
  const mayPairThrough = useAtomValue(
    pairLinkPermissionAtom(
      throughCandidate?.viaEnvironmentId ?? null,
      throughCandidate === null
        ? undefined
        : { environmentId: throughCandidate.environmentId, access },
    ),
  );
  const through =
    throughCandidate !== null &&
    via !== null &&
    mayPairThrough &&
    (reconnect === undefined || throughCandidate.environmentId === reconnect.environmentId) &&
    !throughFailed.has(throughCandidate.environmentId)
      ? throughCandidate
      : null;
  const waiting =
    through === null && (pairing.kind === "checking" || pairing.kind === "unavailable")
      ? pairing
      : null;
  // Home mode: a link starts only at a chosen home, and the link back only when the target is one.
  const startsLinks = homeLinkSourceAllowed(policy, environmentId);
  const backOffer =
    reconnect === undefined && homeLinkBackAllowed(policy, environmentId, targetId)
      ? linkBack.offerFor(targetId)
      : ({ kind: "none" } as const);
  const forSignIns = prefill?.forSignIns === true && prefill.choice === selected;
  const ready =
    (!forSignIns || access === "full-access") &&
    canLink &&
    startsLinks &&
    (reconnect === undefined || reconnect.urls.length > 0) &&
    (through !== null ||
      (selected !== null &&
        (!needsAddress || address.trim().length > 0) &&
        (canMint || pairingCode.trim().length > 0)));
  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    if (!next) {
      setChoice(prefill?.choice ?? null);
      setAddress(prefill?.address ?? "");
      setPasted({ key: "", code: "" });
      setManualFor(null);
      setAccess("approval-required");
      setMintFailed(new Set());
      setThroughFailed(new Set());
      setRenewalFailed(false);
      setAlsoLinkBack(false);
    }
  };
  // Settles to what to link with, or null after reporting why the linked machine gave no code.
  const resolveThrough = async (
    target: NonNullable<typeof through>,
    saved: ReadonlyArray<string> | null,
  ) => {
    const asked = await pairThrough({
      environmentId: target.viaEnvironmentId,
      input: { environmentId: target.environmentId, access },
    });
    if (
      asked._tag === "Success" &&
      asked.value.type === "credential" &&
      asked.value.environmentId === target.environmentId
    ) {
      // A link the source has stays at its own addresses, not the other machine's.
      const [url, ...alternateUrls] = saved ?? asked.value.urls;
      if (url !== undefined) {
        return {
          url,
          ...(alternateUrls.length > 0 ? { alternateUrls } : {}),
          expectedEnvironmentId: target.environmentId,
          expectedLabel: reconnect?.label ?? asked.value.label,
          pairingCode: asked.value.credential,
        };
      }
    }
    if (asked._tag === "Failure" && isAtomCommandInterrupted(asked)) return null;
    setThroughFailed((failed) => new Set(failed).add(target.environmentId));
    failureToast(
      gt`${{ via: via?.label ?? "" }} could not get a pairing code from ${{ target: target.label }}`,
      gt`Enter its address and a pairing code from it instead.`,
    );
    return null;
  };
  // Settles to the code to link with, or null after reporting why there is none.
  const resolvePairingCode = async () => {
    if (!canMint || targetId === null) return pairingCode.trim();
    const minted = await mintPairingCodeOn(targetId, access);
    if (Result.isSuccess(minted)) return minted.success;
    setMintFailed((failed) => new Set(failed).add(targetId));
    failureToast(
      gt`Could not link the environment`,
      linkRequestFailureMessage(minted.failure, resolveMessage),
    );
    return null;
  };
  const submit = async () => {
    const [url, ...alternateUrls] =
      machine !== null && !needsAddress
        ? machine.urls
        : prefilledAddress
          ? [address.trim(), ...(prefill?.alternateAddresses ?? [])]
          : [address.trim()];
    // `ready` already says so; checked again so no path can start a link at a worker.
    if (inFlight.current || !ready || !startsLinks || url === undefined) return;
    inFlight.current = true;
    setBusy(true);
    const throughInput =
      through === null
        ? null
        : await resolveThrough(
            through,
            reconnect?.urls ??
              (prefilledAddress && prefill?.saved ? [url, ...alternateUrls] : null),
          );
    const code = through === null ? await resolvePairingCode() : null;
    const renewal = reconnect === undefined ? {} : { renewLinkedAt: reconnect.linkedAt };
    const result =
      through !== null
        ? throughInput === null
          ? null
          : await link({ environmentId, input: { ...throughInput, ...renewal, access } })
        : code === null
          ? null
          : await link({
              environmentId,
              input: {
                url,
                ...(alternateUrls.length > 0 ? { alternateUrls } : {}),
                // A typed address links alone: only this app's own addresses, or the machine the
                // dialog opened for at its address, name a machine.
                ...(machine !== null && !needsAddress
                  ? { expectedEnvironmentId: machine.environmentId, expectedLabel: machine.label }
                  : prefilledExpected !== null
                    ? {
                        expectedEnvironmentId: prefilledExpected.environmentId,
                        expectedLabel: prefilledExpected.label,
                      }
                    : {}),
                pairingCode: code,
                ...renewal,
                access,
              },
            });
    // The link back is its own link, made on the other machine: it never undoes this one.
    const back =
      result?._tag === "Success" &&
      alsoLinkBack &&
      backOffer.kind === "offered" &&
      linkBack.source !== null &&
      targetId !== null &&
      // The target the box was ticked for can have changed since: the rule is checked on its id.
      homeLinkBackAllowed(policy, environmentId, targetId) &&
      // A typed address can answer as another machine: the picked one links back only if it did.
      result.value.environmentId === targetId
        ? await linkWithMintedCode({
            machine: linkBack.source,
            access,
            mint: mintPairingCodeOn,
            link: async (input) => {
              const reverse = await linkOnTarget({ environmentId: targetId, input });
              return reverse._tag === "Success"
                ? Result.succeed(reverse.value)
                : Result.fail(squashAtomCommandFailure(reverse));
            },
          })
        : null;
    inFlight.current = false;
    setBusy(false);
    if (result === null) return;
    if (result._tag === "Success") {
      const names = { source: source?.label ?? "", target: result.value.label };
      toastManager.add({
        type: "success",
        title:
          back?.kind === "linked"
            ? gt`Linked ${{ source: names.source }} and ${{ target: names.target }} both ways`
            : gt`Linked ${{ label: result.value.label }}`,
      });
      if (back?.kind === "failed") {
        failureToast(
          gt`Could not link ${{ target: names.target }} back to ${{ source: names.source }}`,
          back.detail ?? linkBatchFailureLabel(back.failure, m),
        );
      }
      handleOpenChange(false);
    } else if (!isAtomCommandInterrupted(result)) {
      setRenewalFailed(reconnect !== undefined);
      linkFailureToast(gt`Could not link the environment`, squashAtomCommandFailure(result));
    }
  };
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && busy) return;
        handleOpenChange(next);
      }}
    >
      {trigger}
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            {reconnect !== undefined ? (
              source === null ? (
                gt`Reconnect ${{ target: reconnect.label }}`
              ) : (
                gt`Reconnect ${{ source: source.label }} to ${{ target: reconnect.label }}`
              )
            ) : source === null ? (
              <T>Link an environment</T>
            ) : through !== null ? (
              gt`Link ${{ source: source.label }} to ${{ target: through.label }}`
            ) : machine === null ? (
              gt`Link ${{ label: source.label }} to another machine`
            ) : (
              gt`Link ${{ source: source.label }} to ${{ target: machine.label }}`
            )}
          </DialogTitle>
          <DialogDescription>
            {reconnect !== undefined ? (
              gt`Keep the same access (${{ access: m(accessConfig[access].label) }}) and sign-in sharing settings.`
            ) : (
              <T>
                Agents here can then launch, message and wait on threads there. It appears under
                Authorized clients in that environment's Sharing & access, where it can be revoked.
              </T>
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id={formId}
            className="space-y-4"
            autoComplete="off"
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            {startsLinks ? null : (
              <p className="text-xs text-muted-foreground">
                {gt`Only home machines start agent links.`}
              </p>
            )}
            {reconnect !== undefined ? (
              <>
                <p className="break-all text-xs text-muted-foreground">
                  {reconnect.urls.join(", ")}
                </p>
                {renewalFailed ? (
                  <p role="alert" className="text-xs text-warning">
                    <T>
                      Address changed? In Environments → List, forget the old link and link the new
                      address. Check sign-in sharing again afterward.
                    </T>
                  </p>
                ) : null}
              </>
            ) : machines.length > 0 && (through === null || through !== prefilledThrough) ? (
              <LinkMachineSelect
                machines={machines}
                value={selected}
                disabled={busy}
                onChange={(next) => {
                  // The opt-in names one machine: it does not carry over to another.
                  if (next !== selected) setAlsoLinkBack(false);
                  setChoice(next);
                }}
              />
            ) : null}
            {machine?.linked ? (
              <p className="text-xs text-muted-foreground">
                <T>Already linked. Linking again renews it with the access you pick.</T>
              </p>
            ) : null}
            {through !== null ? (
              <p className="text-xs text-muted-foreground">
                {gt`${{ via: via?.label ?? "" }} links to ${{ target: through.label }} at full access, so it gets the pairing code. No code to paste.`}
              </p>
            ) : null}
            {needsAddress && through === null ? (
              <label className="block space-y-1.5">
                <span className="block text-xs font-medium text-foreground">
                  <T>Address</T>
                </span>
                <Input
                  value={address}
                  onChange={(event) => {
                    setAddress(event.target.value);
                    // Machines found after typing began must not hide the address being typed.
                    if (choice === null) setChoice(ANOTHER_ADDRESS);
                  }}
                  placeholder="https://box.example.ts.net"
                  disabled={busy}
                  autoFocus={machines.length === 0}
                  nativeInput
                  spellCheck={false}
                />
                {machine !== null ? (
                  <span className="block text-xs text-muted-foreground">
                    <T>
                      This app has no address for <Var>{machine.label}</Var> that another machine
                      can reach. Enter its https or Tailscale address.
                    </T>
                  </span>
                ) : null}
              </label>
            ) : null}
            {needsAddress && through === null && address.trim() ? (
              <LinkAddressWarning address={address} />
            ) : null}
            {selected === null || canMint || through !== null ? null : waiting !== null &&
              machine !== null ? (
              <LinkPairingWait
                machine={machine}
                pairing={waiting}
                disabled={busy}
                onUseCode={() => setManualFor(targetKey)}
              />
            ) : (
              <label className="block space-y-1.5">
                <span className="block text-xs font-medium text-foreground">
                  <T>Pairing code</T>
                </span>
                <Input
                  value={pairingCode}
                  onChange={(event) => setPasted({ key: targetKey, code: event.target.value })}
                  placeholder={
                    machine === null
                      ? gt`From Sharing & access there, or tess pair`
                      : gt`Paste the code`
                  }
                  disabled={busy}
                  autoComplete="one-time-code"
                  nativeInput
                  spellCheck={false}
                />
                {machine !== null && pairing.kind === "manual" && pairing.denied ? (
                  <span className="block text-xs text-muted-foreground">
                    <T>
                      Your session on <Var>{machine.label}</Var> cannot create pairing codes.
                    </T>
                  </span>
                ) : null}
                {machine !== null ? (
                  <span className="block text-xs text-muted-foreground">
                    <T>
                      Create a link on <Var>{machine.label}</Var>: Settings → Sharing & access →
                      Authorized clients → Create link, then paste its code here.
                    </T>
                  </span>
                ) : null}
              </label>
            )}
            {reconnect === undefined ? (
              <>
                <LinkAccessPicker value={access} onChange={setAccess} disabled={busy} />
                {forSignIns ? (
                  <p className="text-xs leading-5 text-muted-foreground">
                    <T>
                      Choose Full access to link these machines for sign-in sharing. You’ll choose
                      which sign-ins to share after linking.
                    </T>
                  </p>
                ) : null}
              </>
            ) : null}
            {machine === null || source === null ? null : backOffer.kind === "offered" ? (
              <label className="flex cursor-pointer items-start gap-2.5 text-sm has-data-disabled:cursor-default">
                <Checkbox
                  checked={alsoLinkBack}
                  disabled={busy}
                  onCheckedChange={setAlsoLinkBack}
                />
                <span className="min-w-0 space-y-0.5">
                  <span className="block font-medium text-foreground">
                    {gt`Also link ${{ target: machine.label }} back to ${{ source: source.label }}`}
                  </span>
                  <span className="block text-xs text-muted-foreground">
                    {gt`Agents on ${{ target: machine.label }} can then work on ${{ source: source.label }} too.`}
                  </span>
                </span>
              </label>
            ) : backOffer.kind === "blocked" ? (
              <p className="text-xs text-muted-foreground">
                {linkBackBlockLabel(
                  backOffer.reason,
                  { source: source.label, target: machine.label },
                  m,
                )}
              </p>
            ) : null}
          </form>
        </DialogPanel>
        <DialogFooter variant="bare">
          <DialogClose disabled={busy} render={<Button variant="outline" type="button" />}>
            <T>Cancel</T>
          </DialogClose>
          <Button form={formId} type="submit" disabled={busy || !ready}>
            {reconnect !== undefined
              ? busy
                ? gt`Reconnecting…`
                : gt`Reconnect`
              : busy
                ? gt`Linking…`
                : gt({ context: "verb, links an environment" })`Link`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

/**
 * The production dialog: wires the real roster, routes, home policy, commands and permissions
 * into the view. Its props are the only ones callers get — no override of enforcement.
 */
export function LinkEnvironmentDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly trigger?: ReactNode;
  readonly prefill?: LinkEnvironmentPrefill;
  readonly reconnect?: PeerLink;
}) {
  const { environmentId, open } = props;
  const source = useEnvironment(environmentId);
  const saved = useLinkableMachines(environmentId, open);
  const routes = useLinkThroughRoutes(environmentId, open);
  const policy = useHomeLinkPolicy();
  // Offers are read for every machine the picker can name, so the view's pick needs no new read.
  const linkBack = useLinkBackOffers(
    environmentId,
    [...saved.map((machine) => machine.environmentId), ...routes.keys()],
    open && props.reconnect === undefined,
  );
  const canLink = useAtomValue(peerLinkEnvironment.link.permissionAtom(environmentId));
  const link = useAtomCommand(peerLinkEnvironment.link, {
    label: LINK_COMMAND_LABEL,
    reportFailure: false,
    reportDefect: false,
  });
  const linkOnTarget = useAtomCommand(peerLinkEnvironment.link, {
    label: "link environment back",
    // The failure cause holds the request, and with it the code; keep it out of the console.
    reportFailure: false,
    reportDefect: false,
  });
  const pairThrough = useAtomCommand(peerLinkEnvironment.pairLink, {
    label: "pair link through a linked environment",
    // The answer is a credential; keep it out of the console.
    reportFailure: false,
    reportDefect: false,
  });
  return (
    <LinkEnvironmentDialogView
      {...props}
      source={source}
      canLink={canLink}
      saved={saved}
      routes={routes}
      linkBack={linkBack}
      policy={policy}
      viaLabelAtom={(viaEnvironmentId) =>
        viaEnvironmentId === null ? NO_VIA_LABEL_ATOM : viaLabelAtomFamily(viaEnvironmentId)
      }
      pairLinkPermissionAtom={peerLinkEnvironment.pairLink.permissionAtom}
      actions={{ link, linkOnTarget, pairThrough }}
    />
  );
}

/** What a link's health means for the user, in a sentence. */
export function peerLinkStatusText(
  health: PeerLinkHealth,
  gt: ReturnType<typeof useGT>,
  link?: Pick<PeerLink, "relinkRequired">,
): string {
  return health.kind === "expired"
    ? link?.relinkRequired === true
      ? gt`Pair again to reconnect.`
      : gt`Link expired.`
    : health.kind === "slow"
      ? gt`Slow to answer. It may still be waking up; try again in a moment.`
      : health.kind === "unreachable"
        ? (health.detail ?? gt`Not answering right now.`)
        : health.kind === "failing"
          ? health.detail
          : health.expiresInDays !== null
            ? gt`${plural(
                { days: health.expiresInDays },
                {
                  one: part`Expires in ${{ days: health.expiresInDays }} day. Link it again to renew.`,
                  other: part`Expires in ${{ days: health.expiresInDays }} days. Link it again to renew.`,
                },
              )}`
            : gt`Reachable`;
}

/** Forgets `link` from `environmentId` after the user confirms. */
export function useForgetPeerLink(environmentId: EnvironmentId, link: PeerLinkSummary) {
  const gt = useGT();
  const unlink = useAtomCommand(peerLinkEnvironment.unlink, { label: UNLINK_COMMAND_LABEL });
  const [busy, setBusy] = useState(false);
  const forget = async () => {
    const confirmed = await (requestConfirmDialog(
      gt`Forget ${{ label: link.label }}? Agents here stop working there, their session on ${{ label: link.label }} ends too if it answers, and ${{ label: link.label }}'s session here is revoked too.`,
      { variant: "destructive" },
    ) ?? Promise.resolve(false));
    if (!confirmed) return;
    setBusy(true);
    const result = await unlink({ environmentId, input: { environmentId: link.environmentId } });
    setBusy(false);
    if (result._tag === "Success") {
      if (result.value.removed && result.value.endedThere !== true) {
        toastManager.add({
          type: "warning",
          title: gt`${{ label: link.label }} did not answer`,
          description: gt`Revoke this machine’s session in ${{ label: link.label }}'s Sharing & access to end the session there too.`,
        });
      }
    } else if (!isAtomCommandInterrupted(result)) {
      failureToast(gt`Could not forget the link`, String(squashAtomCommandFailure(result)));
    }
  };
  return { busy, forget };
}
