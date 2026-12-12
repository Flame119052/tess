import {
  canRemoveSandbox,
  duplicateSandboxKey,
  provisionNameIsValid,
  resolveProvisionRequestId,
  sandboxProvisionInput,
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

  const environmentId = sandboxes.environmentId;
  const duplicateKey = duplicateSandboxKey(sandboxes.boxes);
  const nameValid = provisionNameIsValid(name);
  const nameErrorVisible = name.trim().length > 0 && !nameValid;
  const removeInput = removingBox === null ? null : sandboxRemoveInput(removingBox, confirmation);

  const openCreate = () => {
    setCreateError(null);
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
    const input = sandboxProvisionInput(valid, requestId);
    if (input === null) return;
    creatingRef.current = true;
    setCreating(true);
    setCreateError(null);
    const result = await provision({ environmentId, input });
    creatingRef.current = false;
    setCreating(false);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Created sandbox ${{ name: result.value.box.name }}`,
        description: gt`Created through ${{ provider: SANDBOX_PROVIDER }}. It is not connected to Tess.`,
      });
      setIntent(null);
      setName("");
      setAcknowledged(false);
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

  const hide = () => {
    if (creatingRef.current || removingRef.current) return;
    setCreateOpen(false);
    setRemovingBox(null);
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
              description={gt`Sandboxes on the primary environment. Creating one does not connect it to Tess.`}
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
            ) : sandboxes.boxes.length === 0 ? (
              <SettingsRow
                title={gt`No sandboxes`}
                description={gt`There are no sandboxes on this ${{ provider: SANDBOX_PROVIDER }} account.`}
              />
            ) : (
              sandboxes.boxes.map((box) => {
                const removable =
                  sandboxes.canRemove && canRemoveSandbox(box) && duplicateKey === null;
                return (
                  <SettingsRow
                    key={`${box.provider}:${box.accountId}:${box.boxId}`}
                    title={box.name}
                    description={gt`${{ state: sandboxStateLabel(box.state, gt) }} · ${{ provider: SANDBOX_PROVIDER }} · Account ${{ accountId: box.accountId }} · ${{ boxId: box.boxId }}`}
                    status={
                      box.state === "unknown" ? (
                        <span className="block text-destructive">
                          <T>Unknown state. Refresh to check again; removal is unavailable.</T>
                        </span>
                      ) : null
                    }
                    control={
                      <Button
                        size="xs"
                        variant="destructive-outline"
                        disabled={!removable || removing}
                        onClick={() => openRemove(box)}
                      >
                        {gt`Remove`}
                      </Button>
                    }
                  />
                );
              })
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
                incur cost, and it is not connected to Tess.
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
                gt`This permanently deletes ${{ name: removingBox.name }} from your ${{ provider: SANDBOX_PROVIDER }} account. All its files and data will be lost. No Tess connection is removed.`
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
  return (
    <SandboxesSettingsView
      opened={opened}
      onOpenedChange={setOpened}
      data={data}
      actions={{ provision, remove }}
    />
  );
}
