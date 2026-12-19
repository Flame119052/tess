import {
  canAdoptSandbox,
  canForgetManagedSandbox,
  canRemoveSandbox,
  duplicateSandboxKey,
  hasVerifiedSandboxConnection,
  managedLinkForBox,
  provisionNameIsValid,
  resolveProvisionRequestId,
  sandboxAdoptInput,
  sandboxForgetInput,
  sandboxProvisionInput,
  sandboxProvisionOutcome,
  sandboxRemoveInput,
  validProvisionName,
  type ProvisionRequestIntent,
} from "@t3tools/client-runtime/state/sandboxes";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  SandboxBox,
  SandboxManagedLink,
  SandboxesAdoptInput,
  SandboxesAdoptResult,
  SandboxesForgetInput,
  SandboxesForgetResult,
  SandboxesProvisionInput,
  SandboxesProvisionResult,
  SandboxesRemoveInput,
  SandboxesRemoveResult,
} from "@t3tools/contracts";
import { AuthMcpClientAccess, SandboxOperationError } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { T, useGT, useMessages, Var } from "gt-react";
import { useId, useRef, useState } from "react";

import { randomUUID } from "~/lib/utils";
import { useAtomCommand } from "~/state/use-atom-command";
import { sandboxEnvironment, usePrimarySandboxes, type PrimarySandboxes } from "~/state/sandboxes";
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
} from "../ui/dialog";
import { accessConfig } from "../auth/ConnectAgentSurface";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { toastManager } from "../ui/toast";
import { SettingsRow, SettingsSection } from "./settingsLayout";

const SANDBOX_PROVIDER = "instabox";

// Null when the host has no secure random source; creation then fails before any call.
const newRequestId = (): string | null => {
  try {
    return randomUUID();
  } catch {
    return null;
  }
};

type SandboxStage = SandboxOperationError["stage"];

const isSandboxError = Schema.is(SandboxOperationError);

/** Only the bounded stage crosses to the view; raw causes and secrets never render. */
const sandboxStageFromFailure = (
  result: Parameters<typeof squashAtomCommandFailure>[0],
): SandboxStage | null => {
  const error: unknown = squashAtomCommandFailure(result);
  return isSandboxError(error) ? error.stage : null;
};

type Gt = ReturnType<typeof useGT>;

function connectGuidance(stage: SandboxStage | null, gt: Gt): string {
  switch (stage) {
    case "pairing-failed":
      return gt`Pairing didn't finish. Try Connect again for a fresh pairing code. No new sandbox is created.`;
    case "version-mismatch":
      return gt`This sandbox runs a different Tess version. Match the Tess versions on both machines, then try Connect again.`;
    case "port-failed":
      return gt`Instabox couldn't publish a verified HTTPS address. Use Connect on its row to try again. No new purchase.`;
    case "setup-failed":
      return gt`Tess couldn't install or start on this sandbox. Choose Connect to finish setup without another purchase.`;
    case "link-unreachable":
      return gt`This computer couldn't reach Tess on the sandbox. Check your connection, then try Connect again.`;
    case "environment-mismatch":
      return gt`Connect couldn't verify this sandbox. Refresh the list, then try Connect again on this same sandbox.`;
    case "already-managed":
      return gt`This sandbox already has a Tess connection. Refresh the list to see it.`;
    case "not-found":
      return gt`This sandbox is no longer on your Instabox account. Refresh the list.`;
    case "state-unknown":
      return gt`This sandbox isn't running. Refresh the list, wait for it to be running, then try Connect again.`;
    case "account-mismatch":
      return gt`The signed-in Instabox account doesn't match this sandbox. Check the account, refresh the list, then try again.`;
    case "not-allowed":
      return gt`Only your machine can connect to a sandbox. If you're already on it, check that Linked environments is on in Settings → Labs, then try again.`;
    case "confirmation-failed":
      return gt`Connect couldn't be confirmed. Refresh the list. If this row says Connected, you're done. Otherwise try Connect again.`;
    case "not-activated":
      return gt`Your Instabox account isn't activated yet. Activate it, then try Connect again on this same sandbox.`;
    case "invalid-input":
      return gt`Connect was refused for this sandbox. Refresh the list, then try Connect again.`;
    case "jobs-running":
      return gt`Work is still running on this sandbox. Try Connect again when it finishes.`;
    case "stale-revision":
    case "not-managed":
      return gt`This sandbox's connection changed. Refresh the list, then try Connect again.`;
    case "state-unavailable":
    case "state-corrupt":
      return gt`Tess couldn't read or save sandbox connections on this machine. Restart Tess and try Connect again.`;
    default:
      return gt`Connect didn't finish. Refresh the list if needed, then try Connect again on this same sandbox. No new purchase.`;
  }
}

function provisionFailureMessage(
  stage: SandboxStage | null,
  name: string,
  gt: Gt,
): SandboxActionError {
  const unconfirmed = {
    message: gt`We couldn't confirm ${{ name }} was created. Retry with ${{ name }} to reuse this request. If the sandbox appears after Refresh, choose Connect. Changing the name starts a new purchase.`,
  };
  switch (stage) {
    case "invalid-input":
      return {
        message: gt`Creating was refused. Check the name and try again. No sandbox was created for this attempt.`,
      };
    case "not-activated":
      return {
        message: gt`Your Instabox account isn't activated yet. Activate it, then retry with ${{ name }}.`,
      };
    case "account-mismatch":
      return {
        message: gt`The signed-in Instabox account doesn't match. Check the account, then retry with ${{ name }}.`,
      };
    case "not-found":
    case "ambiguous":
    case "environment-mismatch":
      return {
        message: gt`Creating couldn't be verified. Refresh the list before trying again. A different name may create a second paid sandbox.`,
      };
    case "state-unavailable":
    case "state-corrupt":
      return {
        message: gt`Tess couldn't save sandbox connections on this machine. Retry with ${{ name }} to reuse this request.`,
      };
    default:
      return unconfirmed;
  }
}

function removeFailureMessage(stage: SandboxStage | null, gt: Gt): SandboxActionError {
  switch (stage) {
    case "removal-unconfirmed":
      return {
        message: gt`Remove didn't finish. This sandbox is still listed. Refresh the list, then try Remove again if it's there.`,
      };
    case "not-found":
      return {
        message: gt`This sandbox is no longer on your Instabox account. Refresh the list.`,
      };
    case "state-unknown":
      return {
        message: gt`This sandbox's state is unknown, so removal is unavailable. Refresh the list to check again.`,
      };
    case "jobs-running":
      return {
        message: gt`Work is still running on this sandbox. Try Remove again when it finishes.`,
      };
    case "account-mismatch":
      return {
        message: gt`The signed-in Instabox account doesn't match this sandbox. Check the account and refresh the list.`,
      };
    default:
      return {
        message: gt`We couldn't confirm it was removed. Refresh the list and try Remove again if the sandbox is still there.`,
      };
  }
}

function retireFailureMessage(stage: SandboxStage | null, gt: Gt): string {
  switch (stage) {
    case "stale-revision":
    case "not-managed":
      return gt`This connection changed since it was shown. Refresh the list, then try again. Your threads and history stay.`;
    case "not-found":
      return gt`This sandbox is no longer listed. Refresh the list. Your threads and history stay.`;
    default:
      return gt`We couldn't retire this connection. Refresh the list, then try again. Your threads and history stay.`;
  }
}

interface SandboxActionError {
  readonly message: string;
}

function SandboxActionAlert({ error }: { readonly error: SandboxActionError | null }) {
  if (error === null) return null;
  return (
    <div role="alert" className="space-y-1">
      <p className="text-xs text-destructive">{error.message}</p>
    </div>
  );
}

function sandboxStateLabel(state: SandboxBox["state"], gt: ReturnType<typeof useGT>): string {
  switch (state) {
    case "running":
      return gt`Running`;
    case "paused":
      return gt`Paused`;
    case "stopped":
      return gt`Stopped`;
    case "creating":
      return gt`Creating`;
    case "deleting":
      return gt`Deleting`;
    case "error":
      return gt`Error`;
    case "unknown":
      return gt`Unknown`;
  }
}

function SandboxAccessPicker({
  value,
  onChange,
  disabled = false,
}: {
  readonly value: AuthMcpClientAccess;
  readonly onChange: (access: AuthMcpClientAccess) => void;
  readonly disabled?: boolean;
}) {
  const labelId = useId();
  const m = useMessages();
  const selected = accessConfig[value];
  return (
    <div className="space-y-1.5">
      <span id={labelId} className="block text-xs font-medium text-foreground">
        <T>What agents here may do in this sandbox</T>
      </span>
      <Select
        value={value}
        disabled={disabled}
        onValueChange={(next) => {
          if (next !== null) onChange(next as AuthMcpClientAccess);
        }}
      >
        <SelectTrigger aria-labelledby={labelId}>
          <SelectValue>
            <span className="flex items-center gap-2">
              <selected.icon aria-hidden className="size-4" />
              {m(selected.label)}
            </span>
          </SelectValue>
        </SelectTrigger>
        <SelectPopup alignItemWithTrigger={false}>
          {AuthMcpClientAccess.literals.map((option) => {
            const { label, description, icon: Icon } = accessConfig[option];
            return (
              <SelectItem key={option} value={option} hideIndicator>
                <span className="grid min-w-0 gap-0.5 py-0.5">
                  <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                    <Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                    {m(label)}
                  </span>
                  <span className="text-xs leading-4 text-muted-foreground">{m(description)}</span>
                </span>
              </SelectItem>
            );
          })}
        </SelectPopup>
      </Select>
      <p className="text-xs text-muted-foreground">
        {m(selected.description)}{" "}
        <T>
          An agent never gets more access there than its own mode on this computer. Below Full
          access, it can change only threads this link started.
        </T>
      </p>
    </div>
  );
}

function SandboxSetupFields({
  access,
  onAccessChange,
  shareLogins,
  onShareChange,
  disabled = false,
}: {
  readonly access: AuthMcpClientAccess;
  readonly onAccessChange: (access: AuthMcpClientAccess) => void;
  readonly shareLogins: boolean;
  readonly onShareChange: (share: boolean) => void;
  readonly disabled?: boolean;
}) {
  const gt = useGT();
  const canShare = access === "full-access";
  return (
    <div className="space-y-4 rounded-md border border-border/70 p-3">
      <p className="text-xs text-muted-foreground">
        <T>
          InstaADE and other agents use this Tess connection to send work to the sandbox. Choose
          what agents on this computer may do there, then decide whether Tess should share your
          saved provider logins with the sandbox.
        </T>
      </p>
      <SandboxAccessPicker
        value={access}
        disabled={disabled}
        onChange={(next) => {
          onAccessChange(next);
          if (next !== "full-access") onShareChange(false);
        }}
      />
      <label className="flex cursor-pointer items-start gap-2.5 text-sm has-data-disabled:cursor-default">
        <Checkbox
          checked={shareLogins}
          disabled={disabled || !canShare}
          onCheckedChange={(checked) => onShareChange(checked === true)}
          aria-label={gt`Share my provider logins with this sandbox`}
        />
        <span className="min-w-0 space-y-0.5">
          <span className="block">
            <T>Share my provider logins with this sandbox.</T>
          </span>
          <span className="block text-xs text-muted-foreground">
            {!canShare ? (
              <T>Choose Full access above to share provider logins with this sandbox.</T>
            ) : shareLogins ? (
              <T>
                Agents in this sandbox can use your saved provider logins. Tess keeps supported
                sign-ins in sync while sharing is on. Only turn this on for a sandbox you trust.
              </T>
            ) : (
              <T>
                Provider logins stay on this computer and are not sent to the sandbox. Only turn
                this on for a sandbox you trust.
              </T>
            )}
          </span>
        </span>
      </label>
    </div>
  );
}

/** The writes, as the view needs them. Production wires the real commands. */
export interface SandboxesActions {
  readonly provision: (value: {
    readonly environmentId: EnvironmentId;
    readonly input: SandboxesProvisionInput;
  }) => Promise<AtomCommandResult<SandboxesProvisionResult, unknown>>;
  readonly remove: (value: {
    readonly environmentId: EnvironmentId;
    readonly input: SandboxesRemoveInput;
  }) => Promise<AtomCommandResult<SandboxesRemoveResult, unknown>>;
  readonly adopt?: (value: {
    readonly environmentId: EnvironmentId;
    readonly input: SandboxesAdoptInput;
  }) => Promise<AtomCommandResult<SandboxesAdoptResult, unknown>>;
  readonly forgetManaged?: (value: {
    readonly environmentId: EnvironmentId;
    readonly input: SandboxesForgetInput;
  }) => Promise<AtomCommandResult<SandboxesForgetResult, unknown>>;
}

export interface SandboxesViewProps {
  readonly opened: boolean;
  readonly onOpenedChange: (opened: boolean) => void;
  readonly data: PrimarySandboxes;
  readonly actions: SandboxesActions;
}

/** Collapsed until opened, so the provider is not asked on page load. */
export function SandboxesSettingsView({
  opened,
  onOpenedChange,
  data: sandboxes,
  actions,
}: SandboxesViewProps) {
  const gt = useGT();
  const m = useMessages();
  const { provision, remove } = actions;

  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState("");
  const [acknowledged, setAcknowledged] = useState(false);
  const [connectAfterCreate, setConnectAfterCreate] = useState(false);
  const [createAccess, setCreateAccess] = useState<AuthMcpClientAccess>("full-access");
  const [createShareLogins, setCreateShareLogins] = useState(false);
  const [intent, setIntent] = useState<ProvisionRequestIntent | null>(null);
  const [createError, setCreateError] = useState<SandboxActionError | null>(null);
  const [creating, setCreating] = useState(false);
  const creatingRef = useRef(false);

  const [removingBox, setRemovingBox] = useState<SandboxBox | null>(null);
  const [confirmation, setConfirmation] = useState("");
  const [removeError, setRemoveError] = useState<SandboxActionError | null>(null);
  const [removing, setRemoving] = useState(false);
  const removingRef = useRef(false);

  const [connectBox, setConnectBox] = useState<SandboxBox | null>(null);
  const [connectAccess, setConnectAccess] = useState<AuthMcpClientAccess>("full-access");
  const [connectShareLogins, setConnectShareLogins] = useState(false);
  const [connectError, setConnectError] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  const connectingRef = useRef(false);
  const [recoveringKey, setRecoveringKey] = useState<string | null>(null);
  const [recoveryError, setRecoveryError] = useState<{
    readonly key: string;
    readonly message: string;
  } | null>(null);
  const recoveringRef = useRef(false);
  const [retiringLink, setRetiringLink] = useState<SandboxManagedLink | null>(null);
  const [retireError, setRetireError] = useState<string | null>(null);
  const [retiring, setRetiring] = useState(false);
  const retiringRef = useRef(false);

  const links = sandboxes.links ?? [];
  const environmentId = sandboxes.environmentId;
  const duplicateKey = duplicateSandboxKey(sandboxes.boxes);
  const retireableLinks = links.filter(
    (link) =>
      canForgetManagedSandbox(
        link,
        sandboxes.boxes.some((box) => box.accountId === link.accountId && box.boxId === link.boxId),
      ) && sandboxes.canForgetManaged === true,
  );
  const nameValid = provisionNameIsValid(name);
  const nameErrorVisible = name.trim().length > 0 && !nameValid;
  const validName = validProvisionName(name);
  const newPurchaseName =
    intent !== null && validName !== null && validName !== intent.name ? validName : null;
  const removeInput = removingBox === null ? null : sandboxRemoveInput(removingBox, confirmation);

  const openCreate = () => {
    if (intent === null) setCreateError(null);
    setAcknowledged(false);
    setConnectAfterCreate(false);
    setCreateAccess("full-access");
    setCreateShareLogins(false);
    setCreateOpen(true);
  };

  const closeCreate = () => {
    if (creatingRef.current) return;
    setCreateOpen(false);
  };

  const submitCreate = async () => {
    const valid = validProvisionName(name);
    if (creatingRef.current || valid === null || !acknowledged || environmentId === null) return;
    // Reused on retry of this name, so a lost first attempt is adopted, not duplicated.
    const requestId = resolveProvisionRequestId(intent, valid, newRequestId);
    if (requestId === null) {
      // No secure id, no creation: the provider is never called.
      setCreateError({
        message: gt`This sandbox can't be created here because this browser can't generate a secure request id. Open Tess over HTTPS or localhost and try again.`,
      });
      return;
    }
    if (intent?.name !== valid || intent.requestId !== requestId) {
      setIntent({ name: valid, requestId });
    }
    const base = sandboxProvisionInput(valid, requestId, connectAfterCreate);
    if (base === null) return;
    const input = connectAfterCreate
      ? { ...base, access: createAccess, shareProviderLogins: createShareLogins }
      : base;
    creatingRef.current = true;
    setCreating(true);
    setCreateError(null);
    const result = await provision({ environmentId, input });
    creatingRef.current = false;
    setCreating(false);
    if (result._tag === "Success") {
      const outcome = sandboxProvisionOutcome(result.value);
      toastManager.add(
        outcome === "linked"
          ? {
              type: "success",
              title: gt`Created and connected sandbox ${{ name: result.value.box.name }}`,
              description: gt`This computer can now send work to the sandbox.`,
            }
          : outcome === "setup-needed"
            ? {
                type: "success",
                title: gt`Created sandbox ${{ name: result.value.box.name }}`,
                description: result.value.setupStage
                  ? connectGuidance(result.value.setupStage, gt)
                  : gt`Setup didn’t finish. Use Connect on its row to finish without creating another sandbox.`,
              }
            : {
                type: "success",
                title: gt`Created sandbox ${{ name: result.value.box.name }}`,
                description: gt`Created, but not connected. Use Connect on its row when you're ready. No new purchase is needed.`,
              },
      );
      setIntent(null);
      setName("");
      setAcknowledged(false);
      setConnectAfterCreate(false);
      setCreateAccess("full-access");
      setCreateShareLogins(false);
      setCreateOpen(false);
    } else if (!isAtomCommandInterrupted(result)) {
      setCreateError(provisionFailureMessage(sandboxStageFromFailure(result), valid, gt));
    }
  };

  const openRemove = (box: SandboxBox) => {
    setConfirmation("");
    setRemoveError(null);
    setRemovingBox(box);
  };

  const closeRemove = () => {
    if (removingRef.current) return;
    setRemovingBox(null);
  };

  const submitRemove = async () => {
    if (
      removingRef.current ||
      removingBox === null ||
      removeInput === null ||
      environmentId === null
    )
      return;
    removingRef.current = true;
    setRemoving(true);
    setRemoveError(null);
    const result = await remove({ environmentId, input: removeInput });
    removingRef.current = false;
    setRemoving(false);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Removed sandbox ${{ name: result.value.box.name }}`,
        description: gt`The sandbox was removed from your ${{ provider: SANDBOX_PROVIDER }} account.`,
      });
      setRemovingBox(null);
      setConfirmation("");
    } else if (!isAtomCommandInterrupted(result)) {
      setRemoveError(removeFailureMessage(sandboxStageFromFailure(result), gt));
    }
  };

  const openConnect = (box: SandboxBox) => {
    setConnectError(null);
    setConnectAccess("full-access");
    setConnectShareLogins(false);
    setConnectBox(box);
  };

  const closeConnect = () => {
    if (connectingRef.current) return;
    setConnectBox(null);
  };

  const submitConnect = async () => {
    if (
      connectingRef.current ||
      connectBox === null ||
      actions.adopt === undefined ||
      environmentId === null
    )
      return;
    const base = sandboxAdoptInput(connectBox);
    if (base === null) return;
    const input = {
      ...base,
      access: connectAccess,
      shareProviderLogins: connectShareLogins,
    };
    connectingRef.current = true;
    setConnecting(true);
    setConnectError(null);
    const result = await actions.adopt({ environmentId, input });
    connectingRef.current = false;
    setConnecting(false);
    if (result._tag === "Success") {
      const link = result.value.link;
      if (
        link.provider === connectBox.provider &&
        link.environmentId === environmentId &&
        link.accountId === connectBox.accountId &&
        link.boxId === connectBox.boxId &&
        hasVerifiedSandboxConnection(link)
      ) {
        toastManager.add({
          type: "success",
          title: gt`Connected sandbox ${{ name: connectBox.name }}`,
          description: connectShareLogins
            ? gt`This computer can now send work to the sandbox. Provider logins you chose to share are available there.`
            : gt`This computer can now send work to the sandbox.`,
        });
        setConnectBox(null);
      } else {
        setConnectError(
          gt`Setup didn't finish. Refresh the list, then try Connect again. No new sandbox is created.`,
        );
      }
    } else if (!isAtomCommandInterrupted(result)) {
      setConnectError(connectGuidance(sandboxStageFromFailure(result), gt));
    }
  };

  const recoverLink = async (box: SandboxBox) => {
    if (
      recoveringRef.current ||
      actions.adopt === undefined ||
      environmentId === null ||
      sandboxes.canAdopt !== true
    )
      return;
    const base = sandboxAdoptInput(box);
    if (base === null) return;
    const key = `${box.provider}:${box.accountId}:${box.boxId}`;
    recoveringRef.current = true;
    setRecoveringKey(key);
    setRecoveryError(null);
    const result = await actions.adopt({
      environmentId,
      input: { ...base, access: "full-access", shareProviderLogins: true },
    });
    recoveringRef.current = false;
    setRecoveringKey(null);
    if (result._tag === "Success") {
      const link = result.value.link;
      if (
        link.provider === box.provider &&
        link.environmentId === environmentId &&
        link.accountId === box.accountId &&
        link.boxId === box.boxId &&
        hasVerifiedSandboxConnection(link)
      ) {
        toastManager.add({
          type: "success",
          title: gt`Shared provider logins with ${{ name: box.name }}`,
          description: gt`Agents here can now delegate work and use the provider logins you shared with this sandbox.`,
        });
      } else {
        setRecoveryError({
          key,
          message: gt`Setup didn't finish. Refresh the list, then try again. No new sandbox is created.`,
        });
      }
    } else if (!isAtomCommandInterrupted(result)) {
      setRecoveryError({
        key,
        message: connectGuidance(sandboxStageFromFailure(result), gt),
      });
    }
  };

  const submitRetire = async () => {
    if (
      retiringRef.current ||
      retiringLink === null ||
      actions.forgetManaged === undefined ||
      environmentId === null
    )
      return;
    retiringRef.current = true;
    setRetiring(true);
    setRetireError(null);
    const result = await actions.forgetManaged({
      environmentId,
      input: sandboxForgetInput(retiringLink, String(environmentId)),
    });
    retiringRef.current = false;
    setRetiring(false);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Retired the sandbox connection`,
        description: gt`Your threads and history stay.`,
      });
      setRetiringLink(null);
    } else if (!isAtomCommandInterrupted(result)) {
      setRetireError(retireFailureMessage(sandboxStageFromFailure(result), gt));
    }
  };

  const hide = () => {
    if (
      creatingRef.current ||
      removingRef.current ||
      connectingRef.current ||
      recoveringRef.current ||
      retiringRef.current
    )
      return;
    setCreateOpen(false);
    setRemovingBox(null);
    setConnectBox(null);
    setRetiringLink(null);
    onOpenedChange(false);
  };

  return (
    <>
      <SettingsSection id="sandboxes" title={gt`Sandboxes`} hideTitle={!opened}>
        {!opened ? (
          <SettingsRow
            title={gt`Cloud sandboxes`}
            description={
              environmentId === null
                ? gt`No primary environment is available on this device.`
                : gt`Load sandboxes from ${{ provider: SANDBOX_PROVIDER }} on this machine.`
            }
            control={
              environmentId === null ? null : (
                <Button size="sm" variant="outline" onClick={() => onOpenedChange(true)}>
                  <T>Show sandboxes</T>
                </Button>
              )
            }
          />
        ) : environmentId === null ? (
          <SettingsRow
            title={gt`No primary environment`}
            description={gt`Sandboxes are managed on this machine's primary environment, which is not available right now.`}
            control={
              <Button size="sm" variant="outline" onClick={hide}>
                <T>Hide sandboxes</T>
              </Button>
            }
          />
        ) : (
          <>
            <SettingsRow
              title={gt`This machine's ${{ provider: SANDBOX_PROVIDER }} account`}
              description={gt`Sandboxes on the primary environment. Connect a running one to Tess when you want it available here.`}
              control={
                <div className="flex items-center gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={sandboxes.isPending}
                    onClick={() => sandboxes.refresh()}
                  >
                    {sandboxes.isRefreshing
                      ? gt`Refreshing…`
                      : sandboxes.isPending
                        ? gt`Loading…`
                        : gt`Refresh`}
                  </Button>
                  <Button
                    size="sm"
                    variant="default"
                    disabled={!sandboxes.canProvision}
                    onClick={openCreate}
                  >
                    <T>Create a sandbox</T>
                  </Button>
                  <Button size="sm" variant="ghost" onClick={hide}>
                    <T>Hide sandboxes</T>
                  </Button>
                </div>
              }
            />
            <SettingsRow
              title={gt`How sandbox setup works`}
              description={gt`Create a sandbox, then choose Set up Tess on this sandbox or Connect to Tess to run Tess there. Pick what agents on this computer may do in the sandbox. Turn on provider login sharing only for a sandbox you trust; it requires Full access.`}
            />
            {duplicateKey !== null ? (
              <SettingsRow
                title={gt`This list repeats a sandbox`}
                description={gt`Removal is off until a fresh list shows each sandbox once.`}
                status={
                  <span className="block text-destructive">
                    <T>The list could not be trusted for removal.</T>
                  </span>
                }
              />
            ) : null}
            {sandboxes.error !== null ? (
              <SettingsRow
                title={gt`Could not load sandboxes`}
                description={sandboxes.error}
                status={
                  <span className="block text-destructive">
                    <T>Listing failed.</T>
                  </span>
                }
                control={
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={sandboxes.isPending}
                    onClick={() => sandboxes.refresh()}
                  >
                    {sandboxes.isPending ? gt`Retrying…` : gt`Retry`}
                  </Button>
                }
              />
            ) : sandboxes.isPending && sandboxes.boxes.length === 0 ? (
              <SettingsRow title={gt`Loading sandboxes…`} role="status" />
            ) : sandboxes.boxes.length === 0 && retireableLinks.length === 0 ? (
              <SettingsRow
                title={gt`No sandboxes`}
                description={gt`There are no sandboxes on this ${{ provider: SANDBOX_PROVIDER }} account.`}
              />
            ) : (
              <>
                {sandboxes.boxes.map((box) => {
                  const removable =
                    sandboxes.canRemove && canRemoveSandbox(box) && duplicateKey === null;
                  const link = managedLinkForBox(links, box);
                  const verified = hasVerifiedSandboxConnection(link);
                  const boxKey = `${box.provider}:${box.accountId}:${box.boxId}`;
                  const adoptable =
                    actions.adopt !== undefined &&
                    sandboxes.canAdopt === true &&
                    canAdoptSandbox(box, links);
                  const canRecover =
                    verified &&
                    link !== null &&
                    link.access !== undefined &&
                    (link.access !== "full-access" || link.providerLoginSync !== true) &&
                    box.state === "running" &&
                    actions.adopt !== undefined &&
                    sandboxes.canAdopt === true;
                  return (
                    <SettingsRow
                      key={`${box.provider}:${box.accountId}:${box.boxId}`}
                      title={box.name}
                      description={gt`${{ state: sandboxStateLabel(box.state, gt) }} · ${{ provider: SANDBOX_PROVIDER }} · Account ${{ accountId: box.accountId }} · ${{ boxId: box.boxId }}`}
                      status={
                        <>
                          {box.state === "unknown" ? (
                            <span className="block text-destructive">
                              <T>Unknown state. Refresh to check again; removal is unavailable.</T>
                            </span>
                          ) : null}
                          {verified ? (
                            <>
                              <span className="block text-muted-foreground">
                                <T>Connected here.</T>
                              </span>
                              {link !== null && link.access !== undefined ? (
                                <span className="block text-muted-foreground">
                                  {link.providerLoginSync === true
                                    ? gt`${{ access: m(accessConfig[link.access].label) }} · Provider logins shared with this sandbox.`
                                    : gt`${{ access: m(accessConfig[link.access].label) }} · Provider logins stay on this computer.`}
                                </span>
                              ) : null}
                              {canRecover ? (
                                <span className="block text-muted-foreground">
                                  {recoveringKey === boxKey
                                    ? gt`Sharing provider logins and enabling delegation…`
                                    : link?.access === "full-access"
                                      ? gt`Provider logins aren't shared with this sandbox yet.`
                                      : gt`Agents in this sandbox may not have the provider logins or full delegation you expect.`}
                                </span>
                              ) : null}
                              {recoveryError?.key === boxKey ? (
                                <span role="alert" className="block text-destructive">
                                  {recoveryError.message}
                                </span>
                              ) : null}
                            </>
                          ) : link !== null && link.state === "quarantined" ? (
                            <span className="block text-muted-foreground">
                              <T>Not connected. This box has gone missing; cleanup is pending.</T>
                            </span>
                          ) : link !== null ? (
                            <span className="block text-muted-foreground">
                              {adoptable ? (
                                <T>
                                  Not connected yet. Use Connect on this row to finish setup. No new
                                  purchase.
                                </T>
                              ) : (
                                <T>Not connected yet.</T>
                              )}
                            </span>
                          ) : adoptable ? (
                            <span className="block text-muted-foreground">
                              <T>
                                Created, but not connected here yet. Use Connect on this row. No new
                                purchase is needed.
                              </T>
                            </span>
                          ) : (
                            <span className="block text-muted-foreground">
                              <T>Not connected here yet.</T>
                            </span>
                          )}
                        </>
                      }
                      control={
                        <span className="flex flex-wrap items-center gap-2">
                          {adoptable ? (
                            <Button
                              size="xs"
                              variant="default"
                              disabled={connecting || recoveringKey !== null}
                              onClick={() => openConnect(box)}
                            >
                              {gt`Connect to Tess`}
                            </Button>
                          ) : null}
                          {canRecover ? (
                            <Button
                              size="xs"
                              variant="outline"
                              disabled={recoveringKey !== null || connecting}
                              onClick={() => void recoverLink(box)}
                            >
                              {recoveringKey === boxKey
                                ? gt`Sharing…`
                                : gt`Share logins & enable delegation`}
                            </Button>
                          ) : null}
                          <Button
                            size="xs"
                            variant="destructive-outline"
                            disabled={!removable || removing}
                            onClick={() => openRemove(box)}
                          >
                            {gt`Remove`}
                          </Button>
                        </span>
                      }
                    />
                  );
                })}
                {retireableLinks.map((link) => (
                  <SettingsRow
                    key={`retire:${link.accountId}:${link.boxId}`}
                    title={gt`Missing sandbox ${{ boxId: link.boxId }}`}
                    description={gt`This box is no longer on your ${{ provider: SANDBOX_PROVIDER }} account. Retiring its connection here keeps your threads and history.`}
                    control={
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={retiring}
                        onClick={() => {
                          setRetireError(null);
                          setRetiringLink(link);
                        }}
                      >
                        {gt`Retire connection`}
                      </Button>
                    }
                  />
                ))}
              </>
            )}
          </>
        )}
      </SettingsSection>

      <Dialog
        open={createOpen}
        onOpenChange={(next) => (next ? setCreateOpen(true) : closeCreate())}
      >
        <DialogPopup className="max-w-md">
          <DialogHeader>
            <DialogTitle>
              <T>Create a sandbox</T>
            </DialogTitle>
            <DialogDescription>
              <T>
                Create a cloud sandbox through <Var>{SANDBOX_PROVIDER}</Var> on this machine. It may
                incur cost. Tess setup is optional.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="space-y-4">
              <label className="block space-y-1.5">
                <span className="block text-xs font-medium text-foreground">
                  <T>Sandbox name</T>
                </span>
                <Input
                  value={name}
                  onChange={(event) => {
                    const next = event.target.value;
                    if (intent && next.trim() !== name.trim()) setAcknowledged(false);
                    setName(next);
                  }}
                  placeholder={gt`Sandbox name`}
                  aria-label={gt`Sandbox name`}
                  disabled={creating}
                  nativeInput
                  spellCheck={false}
                />
              </label>
              {nameErrorVisible ? (
                <p className="text-xs text-destructive">
                  <T>
                    Use 1 to 64 characters, starting with a letter or number, then letters, numbers,
                    spaces, dots, hyphens or underscores.
                  </T>
                </p>
              ) : null}
              {newPurchaseName !== null && intent !== null ? (
                <p className="text-xs font-medium text-destructive">
                  {gt`“${{ newName: newPurchaseName }}” is different from the unconfirmed “${{ originalName: intent.name }}”. Creating with this name starts a new purchase and may cost extra.`}
                </p>
              ) : null}
              <label className="flex cursor-pointer items-start gap-2.5 text-sm has-data-disabled:cursor-default">
                <Checkbox
                  checked={acknowledged}
                  disabled={creating || !sandboxes.canProvision}
                  onCheckedChange={(checked) => setAcknowledged(checked === true)}
                  aria-label={gt`I understand creating this sandbox may incur cost`}
                />
                <span className="min-w-0 space-y-0.5">
                  <span className="block">
                    <T>I understand creating this sandbox may incur cost.</T>
                  </span>
                </span>
              </label>
              <label className="flex cursor-pointer items-start gap-2.5 text-sm has-data-disabled:cursor-default">
                <Checkbox
                  checked={connectAfterCreate}
                  disabled={creating || !sandboxes.canProvision}
                  onCheckedChange={(checked) => setConnectAfterCreate(checked === true)}
                  aria-label={gt`Set up Tess on this sandbox`}
                />
                <span className="min-w-0 space-y-0.5">
                  <span className="block">
                    <T>Set up Tess on this sandbox.</T>
                  </span>
                  {connectAfterCreate ? (
                    <span className="block text-xs text-muted-foreground">
                      <T>
                        Tess will install and start on the sandbox at a public HTTPS address
                        protected by Tess sign-in. This computer can send work to the sandbox.
                      </T>
                    </span>
                  ) : null}
                </span>
              </label>
              {connectAfterCreate ? (
                <SandboxSetupFields
                  access={createAccess}
                  onAccessChange={setCreateAccess}
                  shareLogins={createShareLogins}
                  onShareChange={setCreateShareLogins}
                  disabled={creating}
                />
              ) : null}
              {!sandboxes.canProvision ? (
                <p className="text-xs text-muted-foreground">
                  <T>Your connection doesn't have permission to create sandboxes here.</T>
                </p>
              ) : null}
              <SandboxActionAlert error={createError} />
            </div>
          </DialogPanel>
          <DialogFooter variant="bare">
            <DialogClose disabled={creating} render={<Button variant="outline" type="button" />}>
              <T>Cancel</T>
            </DialogClose>
            <Button
              variant="default"
              disabled={creating || !nameValid || !acknowledged || !sandboxes.canProvision}
              onClick={() => void submitCreate()}
            >
              {creating ? gt`Creating…` : gt`Create sandbox`}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>

      <Dialog
        open={connectBox !== null}
        onOpenChange={(next) => (next ? undefined : closeConnect())}
      >
        <DialogPopup className="max-w-md">
          <DialogHeader>
            <DialogTitle>
              {connectBox !== null
                ? gt`Connect ${{ name: connectBox.name }} to Tess?`
                : gt`Connect to Tess?`}
            </DialogTitle>
            <DialogDescription>
              <T>
                Tess will install and start on this existing sandbox at a public HTTPS address
                protected by Tess sign-in. No new purchase is made. This computer can send work to
                the sandbox.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="space-y-4">
              <SandboxSetupFields
                access={connectAccess}
                onAccessChange={setConnectAccess}
                shareLogins={connectShareLogins}
                onShareChange={setConnectShareLogins}
                disabled={connecting}
              />
              {connectError !== null ? (
                <p role="alert" className="text-xs text-destructive">
                  {connectError}
                </p>
              ) : null}
            </div>
          </DialogPanel>
          <DialogFooter variant="bare">
            <DialogClose disabled={connecting} render={<Button variant="outline" type="button" />}>
              <T>Cancel</T>
            </DialogClose>
            <Button
              variant="default"
              disabled={connecting || recoveringKey !== null || sandboxes.canAdopt !== true}
              onClick={() => void submitConnect()}
            >
              {connecting ? gt`Connecting…` : gt`Connect sandbox`}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>

      <Dialog
        open={removingBox !== null}
        onOpenChange={(next) => (next ? undefined : closeRemove())}
      >
        <DialogPopup className="max-w-md">
          <DialogHeader>
            <DialogTitle>
              {removingBox !== null
                ? gt`Remove ${{ name: removingBox.name }}?`
                : gt`Remove sandbox?`}
            </DialogTitle>
            <DialogDescription>
              {removingBox !== null ? (
                gt`This permanently deletes ${{ name: removingBox.name }} from your ${{ provider: SANDBOX_PROVIDER }} account. All its files and data will be lost. Its managed connection here is retired; your threads and history stay.`
              ) : (
                <T>Remove this sandbox?</T>
              )}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="space-y-4">
              <label className="block space-y-1.5">
                <span className="block text-xs font-medium text-foreground">
                  {removingBox !== null ? (
                    gt`Type ${{ name: removingBox.name }} to confirm`
                  ) : (
                    <T>Type the sandbox name to confirm</T>
                  )}
                </span>
                <Input
                  value={confirmation}
                  onChange={(event) => setConfirmation(event.target.value)}
                  placeholder={removingBox?.name ?? ""}
                  aria-label={
                    removingBox !== null
                      ? gt`Type ${{ name: removingBox.name }} to confirm`
                      : gt`Type the sandbox name to confirm`
                  }
                  disabled={removing}
                  nativeInput
                  spellCheck={false}
                />
              </label>
              <SandboxActionAlert error={removeError} />
            </div>
          </DialogPanel>
          <DialogFooter variant="bare">
            <DialogClose disabled={removing} render={<Button variant="outline" type="button" />}>
              <T>Cancel</T>
            </DialogClose>
            <Button
              variant="destructive"
              disabled={removing || removeInput === null || !sandboxes.canRemove}
              onClick={() => void submitRemove()}
            >
              {removing ? gt`Removing…` : gt`Remove permanently`}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>

      <Dialog
        open={retiringLink !== null}
        onOpenChange={(next) =>
          next ? undefined : retiringRef.current ? undefined : setRetiringLink(null)
        }
      >
        <DialogPopup className="max-w-md">
          <DialogHeader>
            <DialogTitle>
              <T>Retire this sandbox connection?</T>
            </DialogTitle>
            <DialogDescription>
              <T>
                Tess removes the link if its records show that Tess created it for this sandbox.
                Links you added yourself and your threads stay.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            {retireError !== null ? (
              <p role="alert" className="text-xs text-destructive">
                {retireError}
              </p>
            ) : null}
          </DialogPanel>
          <DialogFooter variant="bare">
            <DialogClose disabled={retiring} render={<Button variant="outline" type="button" />}>
              <T>Cancel</T>
            </DialogClose>
            <Button
              variant="destructive"
              disabled={retiring || sandboxes.canForgetManaged !== true}
              onClick={() => void submitRetire()}
            >
              {retiring ? gt`Retiring…` : gt`Retire connection`}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}

export function SandboxesSettings() {
  const [opened, setOpened] = useState(false);
  const data = usePrimarySandboxes(opened);
  const provision = useAtomCommand(sandboxEnvironment.provision, {
    label: "create sandbox",
    reportFailure: false,
  });
  const remove = useAtomCommand(sandboxEnvironment.remove, {
    label: "remove sandbox",
    reportFailure: false,
  });
  const adopt = useAtomCommand(sandboxEnvironment.adopt, {
    label: "connect sandbox",
    reportFailure: false,
  });
  const forgetManaged = useAtomCommand(sandboxEnvironment.forgetManaged, {
    label: "retire sandbox connection",
    reportFailure: false,
  });
  return (
    <SandboxesSettingsView
      opened={opened}
      onOpenedChange={setOpened}
      data={data}
      actions={{ provision, remove, adopt, forgetManaged }}
    />
  );
}
