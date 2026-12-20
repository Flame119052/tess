import {
  type EnvironmentId,
  type ProviderInstanceId,
  type ProviderLifecycleDescribeResult,
  type ProviderLifecycleStepResult,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../ui/dialog";
import { toastManager } from "../ui/toast";

export function ProviderRemovalDialog({
  open,
  onOpenChange,
  environmentId,
  environmentLabel,
  instanceId,
  displayName,
  describe,
  describeFailed,
  onRemoved,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly instanceId: ProviderInstanceId;
  readonly displayName: string;
  readonly describe: ProviderLifecycleDescribeResult | null;
  readonly describeFailed: boolean;
  readonly onRemoved: () => void;
}) {
  const gt = useGT();
  const removeCommand = useAtomCommand(serverEnvironment.removeProviderLifecycle, {
    reportFailure: false,
  });
  const [signOut, setSignOut] = useState(false);
  const [uninstall, setUninstall] = useState(false);
  const [busy, setBusy] = useState(false);
  const [incomplete, setIncomplete] = useState<ReadonlyArray<ProviderLifecycleStepResult> | null>(
    null,
  );

  const stepLabel = (step: ProviderLifecycleStepResult["step"]): string => {
    switch (step) {
      case "sign-out":
        return gt`Sign out`;
      case "uninstall-install":
        return gt`Uninstall the CLI`;
      case "remove-settings":
        return gt`Remove the settings`;
      case "remove-managed-binary":
        return gt`Remove the downloaded agent`;
      case "delete-local-data":
        return gt`Delete local data`;
    }
  };

  const stepText = (step: ProviderLifecycleStepResult) =>
    step.detail === undefined ? stepLabel(step.step) : `${stepLabel(step.step)}: ${step.detail}`;

  const remove = async () => {
    if (busy) return;
    setBusy(true);
    setIncomplete(null);
    const result = await removeCommand({
      environmentId,
      input: {
        instanceId,
        ...(signOut ? { signOut: true } : {}),
        ...(uninstall ? { uninstall: true } : {}),
      },
    });
    setBusy(false);
    if (result._tag !== "Success") {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not remove the provider`,
        description:
          error instanceof Error
            ? (thrownErrorMessage(error) ?? error.message)
            : gt`The provider could not be removed.`,
      });
      return;
    }
    const local = result.value.local;
    const failed = local.steps.filter((step) => step.outcome === "failed");
    const problems = local.steps.filter(
      (step) => step.outcome === "failed" || step.detail !== undefined,
    );
    if (!local.removedFromSettings) {
      setIncomplete(failed);
      toastManager.add({
        type: "warning",
        title: gt`Removal incomplete`,
        description:
          failed.length === 0
            ? gt`The provider's settings were not removed, so it is still configured.`
            : failed.map(stepText).join("\n"),
      });
      return;
    }
    onRemoved();
    onOpenChange(false);
    const signOutFailed = local.steps.some(
      (step) => step.step === "sign-out" && step.outcome === "failed",
    );
    if (signOutFailed) {
      toastManager.add({
        type: "warning",
        title: gt`Removed ${{ provider: displayName }} from ${{ machine: environmentLabel }}, but sign-out failed`,
        description: gt`Sign out from the provider's app or CLI yourself.`,
      });
      return;
    }
    toastManager.add(
      problems.length === 0
        ? {
            type: "success",
            title: gt`Removed ${{ provider: displayName }} from ${{ machine: environmentLabel }}`,
            description: gt`Thread and usage history stay.`,
          }
        : {
            type: "warning",
            title: gt`Removed ${{ provider: displayName }} from ${{ machine: environmentLabel }}, with notes`,
            description: problems.map(stepText).join("\n"),
          },
    );
  };

  const sharedLogin = describe?.sharedLogin ?? [];
  const sharedRuntime = describe?.sharedRuntime ?? [];
  const signOutLabel =
    sharedLogin.length === 0
      ? gt`Also sign out of the saved account`
      : gt`Also sign out here and in the other instances using this login`;
  const uninstallLabel = gt`Also uninstall the CLI and delete this provider's local data here`;
  const runtimeNames = sharedRuntime.map((entry) => entry.displayName).join(", ");

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && busy) return;
        if (!next) setIncomplete(null);
        onOpenChange(next);
      }}
    >
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            {incomplete === null
              ? gt`Remove ${{ provider: displayName }} from ${{ machine: environmentLabel }}?`
              : gt`Removal incomplete`}
          </DialogTitle>
          <DialogDescription>
            {incomplete === null
              ? gt`This deletes the provider's settings on this machine. Its threads and usage history stay.`
              : gt`The provider's settings are still here, so it is still configured. Retry after fixing the problem below.`}
          </DialogDescription>
        </DialogHeader>
        {incomplete !== null && incomplete.length > 0 ? (
          <div className="rounded-md border border-warning/40 px-3 py-2 text-sm">
            <p className="font-medium text-warning">
              <T>Failed steps</T>
            </p>
            <ul className="mt-1 list-disc space-y-0.5 ps-4 text-muted-foreground">
              {incomplete.map((step) => (
                <li key={step.step}>{stepText(step)}</li>
              ))}
            </ul>
          </div>
        ) : null}
        {describeFailed ? (
          <p className="text-sm text-destructive">
            <T>The provider's removal options could not be read. Try again.</T>
          </p>
        ) : describe === null ? (
          <p className="text-sm text-muted-foreground">
            <T>Reading what removing this provider changes…</T>
          </p>
        ) : (
          <div className="space-y-3">
            {describe.signedIn ? (
              <label className="flex cursor-pointer items-start gap-2.5 text-sm">
                <Checkbox
                  checked={signOut}
                  disabled={busy}
                  onCheckedChange={(checked) => setSignOut(checked === true)}
                />
                <span className="min-w-0 space-y-0.5">
                  <span className="block font-medium text-foreground">{signOutLabel}</span>
                  {sharedLogin.length > 0 ? (
                    <span className="block text-xs text-muted-foreground">
                      {gt`This also signs out ${{ instances: sharedLogin.map((entry) => entry.displayName).join(", ") }} on this machine.`}
                    </span>
                  ) : null}
                </span>
              </label>
            ) : null}
            {describe.canUninstall ? (
              <label
                className={
                  sharedRuntime.length === 0
                    ? "flex cursor-pointer items-start gap-2.5 text-sm"
                    : "flex items-start gap-2.5 text-sm text-muted-foreground"
                }
              >
                <Checkbox
                  checked={uninstall}
                  disabled={busy || sharedRuntime.length > 0}
                  onCheckedChange={(checked) => setUninstall(checked === true)}
                />
                <span className="min-w-0 space-y-0.5">
                  <span className="block font-medium text-foreground">{uninstallLabel}</span>
                  {sharedRuntime.length > 0 ? (
                    <span className="block text-xs text-muted-foreground">
                      {gt`${{ provider: displayName }} is also used by: ${{ instances: runtimeNames }}. Uninstalling here would break the other instances that use it.`}
                    </span>
                  ) : (
                    <span className="block text-xs text-muted-foreground">
                      <T>
                        Deleted local data cannot be restored. Reinstalling and signing in again is
                        the only way back.
                      </T>
                    </span>
                  )}
                </span>
              </label>
            ) : null}
            <div className="rounded-md border border-border/60 px-3 py-2 text-xs text-muted-foreground">
              {describe.linkedRemoval === "supported" ? (
                <T>Linked machines can be included in this removal.</T>
              ) : (
                <T>
                  Removing it on linked machines is not available yet. Their provider instances,
                  CLIs and sign-ins stay as they are.
                </T>
              )}
            </div>
          </div>
        )}
        <DialogFooter variant="bare">
          <DialogClose disabled={busy} render={<Button variant="outline" type="button" />}>
            <T>Cancel</T>
          </DialogClose>
          <Button
            type="button"
            variant="destructive"
            disabled={busy || describe === null}
            onClick={() => void remove()}
          >
            {busy ? gt`Removing…` : gt`Remove provider`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
