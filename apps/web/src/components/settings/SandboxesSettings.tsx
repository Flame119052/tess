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
import { T, useGT, Var } from "gt-react";
import { useRef, useState } from "react";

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
import { Input } from "../ui/input";
import { stackedThreadToast, toastManager } from "../ui/toast";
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

const failureText = (result: Parameters<typeof squashAtomCommandFailure>[0]): string => {
  const error = squashAtomCommandFailure(result);
  return error instanceof Error ? error.message : String(error);
};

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
  const { provision, remove } = actions;

  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState("");
  const [acknowledged, setAcknowledged] = useState(false);
  const [connectAfterCreate, setConnectAfterCreate] = useState(false);
  const [intent, setIntent] = useState<ProvisionRequestIntent | null>(null);
  const [createError, setCreateError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const creatingRef = useRef(false);

  const [removingBox, setRemovingBox] = useState<SandboxBox | null>(null);
  const [confirmation, setConfirmation] = useState("");
  const [removeError, setRemoveError] = useState<string | null>(null);
  const [removeFailure, setRemoveFailure] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  const removingRef = useRef(false);

  const [connectBox, setConnectBox] = useState<SandboxBox | null>(null);
  const [connectError, setConnectError] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  const connectingRef = useRef(false);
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
  const removeInput = removingBox === null ? null : sandboxRemoveInput(removingBox, confirmation);

  const openCreate = () => {
    setCreateError(null);
    setConnectAfterCreate(false);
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
      setCreateError(
        gt`This sandbox can't be created here because this browser can't generate a secure request id. Open Tess over HTTPS or localhost and try again.`,
      );
      return;
    }
    if (intent?.name !== valid || intent.requestId !== requestId) {
      setIntent({ name: valid, requestId });
    }
    const input = sandboxProvisionInput(valid, requestId, connectAfterCreate);
    if (input === null) return;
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
                description: gt`Setup didn’t finish. Use Connect on its row to finish without creating another sandbox.`,
              }
            : {
                type: "success",
                title: gt`Created sandbox ${{ name: result.value.box.name }}`,
                description: gt`You can connect this sandbox later with Connect to Tess.`,
              },
      );
      setIntent(null);
      setName("");
      setAcknowledged(false);
      setConnectAfterCreate(false);
      setCreateOpen(false);
    } else if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not confirm the sandbox was created`,
          description: failureText(result),
        }),
      );
      setCreateError(
        gt`We couldn't confirm it was created. Try again: the same request is reused, so no duplicate is created if the first attempt went through.`,
      );
    }
  };

  const openRemove = (box: SandboxBox) => {
    setConfirmation("");
    setRemoveError(null);
    setRemoveFailure(null);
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
    setRemoveFailure(null);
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
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not confirm the sandbox was removed`,
          description: failureText(result),
        }),
      );
      setRemoveError(gt`We couldn't confirm it was removed. If it's still listed, try again.`);
      setRemoveFailure(failureText(result));
    }
  };

  const openConnect = (box: SandboxBox) => {
    setConnectError(null);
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
    const input = sandboxAdoptInput(connectBox);
    if (input === null) return;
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
          description: gt`This computer can now send work to the sandbox.`,
        });
        setConnectBox(null);
      } else {
        setConnectError(
          gt`Setup didn't finish. Refresh the list, then try Connect again. No new sandbox is created.`,
        );
      }
    } else if (!isAtomCommandInterrupted(result)) {
      setConnectError(failureText(result));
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
        description: gt`Your threads and history stay. Only this box's managed record here is gone.`,
      });
      setRetiringLink(null);
    } else if (!isAtomCommandInterrupted(result)) {
      setRetireError(failureText(result));
    }
  };

  const hide = () => {
    if (creatingRef.current || removingRef.current || connectingRef.current || retiringRef.current)
      return;
    setCreateOpen(false);
    setRemovingBox(null);
    setConnectBox(null);
    setRetiringLink(null);
    onOpenedChange(false);
  };

  return (
    <>
      <SettingsSection title={gt`Sandboxes`}>
        {!opened ? (
          <SettingsRow
            title={gt`Cloud sandboxes`}
            description={
              environmentId === null
                ? gt`No primary environment is available on this device.`
                : gt`Cloud sandboxes through ${{ provider: SANDBOX_PROVIDER }} on this machine. Nothing is loaded until you open this section.`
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
                    {sandboxes.isPending ? gt`Loading…` : gt`Refresh`}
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
                  const adoptable =
                    actions.adopt !== undefined &&
                    sandboxes.canAdopt === true &&
                    canAdoptSandbox(box, links);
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
                            <span className="block text-muted-foreground">
                              <T>Connected here.</T>
                            </span>
                          ) : link !== null && link.state === "quarantined" ? (
                            <span className="block text-muted-foreground">
                              <T>Not connected. This box has gone missing; cleanup is pending.</T>
                            </span>
                          ) : link !== null ? (
                            <span className="block text-muted-foreground">
                              <T>Not connected yet. Connect to Tess to finish setup.</T>
                            </span>
                          ) : (
                            <span className="block text-muted-foreground">
                              <T>Not connected here yet.</T>
                            </span>
                          )}
                        </>
                      }
                      control={
                        <span className="flex items-center gap-2">
                          {adoptable ? (
                            <Button
                              size="xs"
                              variant="outline"
                              disabled={connecting}
                              onClick={() => openConnect(box)}
                            >
                              {gt`Connect to Tess`}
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
                  onChange={(event) => setName(event.target.value)}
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
                        Provider sign-ins stay here.
                      </T>
                    </span>
                  ) : null}
                </span>
              </label>
              {!sandboxes.canProvision ? (
                <p className="text-xs text-muted-foreground">
                  <T>Your connection doesn't have permission to create sandboxes here.</T>
                </p>
              ) : null}
              {createError !== null ? (
                <div role="alert" className="space-y-1">
                  <p className="text-xs text-destructive">{createError}</p>
                </div>
              ) : null}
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
                Tess will install and start on the sandbox at a public HTTPS address protected by
                Tess sign-in. This computer can send work to the sandbox. Provider sign-ins stay
                here.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            {connectError !== null ? (
              <p role="alert" className="text-xs text-destructive">
                {connectError}
              </p>
            ) : null}
          </DialogPanel>
          <DialogFooter variant="bare">
            <DialogClose disabled={connecting} render={<Button variant="outline" type="button" />}>
              <T>Cancel</T>
            </DialogClose>
            <Button
              variant="default"
              disabled={connecting || sandboxes.canAdopt !== true}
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
              {removeError !== null ? (
                <div role="alert" className="space-y-1">
                  <p className="text-xs text-destructive">{removeError}</p>
                  {removeFailure !== null ? (
                    <p className="text-xs text-muted-foreground">{removeFailure}</p>
                  ) : null}
                </div>
              ) : null}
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
                This box is no longer on your instabox account. Retiring its connection here only
                removes this machine's managed record for it. Your threads, work and history stay.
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
