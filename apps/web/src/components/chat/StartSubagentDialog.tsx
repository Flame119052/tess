import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { delegateTaskErrorMessage } from "@t3tools/client-runtime/state/subagent-display";
import type {
  OrchestrationV2DelegateTaskResult,
  OrchestrationV2DelegationTarget,
  ProjectId,
  ProviderInstanceId,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useId, useState } from "react";

import { useEnvironmentMachines } from "~/state/environments";
import { orchestrationEnvironment } from "~/state/orchestration";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Radio, RadioGroup } from "../ui/radio-group";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { stackedThreadToast, toastManager } from "../ui/toast";

const AUTO_DESTINATION = "auto";
const LOCAL_DESTINATION = "local";
const SERVER_DEFAULT = "default";

export function StartSubagentDialog(props: {
  readonly threadRef: ScopedThreadRef;
  readonly parentModelSelection: {
    readonly instanceId: ProviderInstanceId;
    readonly model: string;
  };
  readonly hasParentRun: boolean;
  readonly onClose: () => void;
  readonly onLaunched: (result: OrchestrationV2DelegateTaskResult, task: string) => void;
}) {
  const gt = useGT();
  const { threadRef } = props;
  const machines = useEnvironmentMachines();
  // The parent server lists its linked machines itself (providers, projects, reachability),
  // so a linked-only machine appears here even when this app never connects to it directly.
  const targets = useEnvironmentQuery(
    orchestrationEnvironment.listDelegationTargets({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId },
    }),
  );
  const delegateTask = useAtomCommand(orchestrationEnvironment.delegateTask, {
    reportFailure: false,
  });
  const [task, setTask] = useState("");
  const [destination, setDestination] = useState<string>(AUTO_DESTINATION);
  const [projectOverride, setProjectOverride] = useState<ProjectId | null>(null);
  const [providerOverride, setProviderOverride] = useState<string | null>(null);
  const [modelOverride, setModelOverride] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const taskFieldId = useId();
  const requestId = `ui-launch:${taskFieldId}`;

  const allTargets = targets.data?.targets ?? [];
  const localTarget = allTargets.find((target) => target.isLocal);
  const linkedTargets = allTargets.filter((target) => !target.isLocal);
  // A destination picked from an earlier listing may no longer exist; fall back to Auto
  // rather than launching at a stale machine.
  const effectiveDestination =
    destination === AUTO_DESTINATION ||
    destination === LOCAL_DESTINATION ||
    linkedTargets.some((target) => target.environmentId === destination)
      ? destination
      : AUTO_DESTINATION;
  const chosenTarget: OrchestrationV2DelegationTarget | undefined =
    effectiveDestination === LOCAL_DESTINATION
      ? localTarget
      : effectiveDestination === AUTO_DESTINATION
        ? undefined
        : linkedTargets.find((target) => target.environmentId === effectiveDestination);
  const isLinkedDestination =
    effectiveDestination !== AUTO_DESTINATION && effectiveDestination !== LOCAL_DESTINATION;

  const providers = chosenTarget?.providers ?? [];
  const resolvedProvider =
    providerOverride === SERVER_DEFAULT
      ? undefined
      : (providers.find((entry) => entry.providerInstanceId === providerOverride) ??
        providers.find(
          (entry) => entry.providerInstanceId === props.parentModelSelection.instanceId,
        ) ??
        providers[0]);
  const models = resolvedProvider?.models ?? [];
  const resolvedModel =
    modelOverride === SERVER_DEFAULT
      ? undefined
      : (models.find((entry) => entry.id === modelOverride) ??
        models.find((entry) => entry.id === props.parentModelSelection.model) ??
        models[0]);

  const chosenProjectId =
    chosenTarget?.isLocal === false
      ? (projectOverride ?? chosenTarget.matchedProjectId ?? undefined)
      : undefined;

  // Busy is not an option reason: a reachable, writable machine stays selectable and
  // queues through the normal delegation path, exactly as an agent-started task does.
  const anyLinkedAvailable = linkedTargets.some((target) => target.reason === null);
  const loading = targets.data === null && targets.error === null;
  const launchDisabledReason = !props.hasParentRun
    ? gt`Send a message in this thread first, then start an agent from it.`
    : task.trim() === ""
      ? gt`Describe the task first.`
      : submitting
        ? null
        : loading
          ? gt`Looking up machines…`
          : targets.error !== null && effectiveDestination !== LOCAL_DESTINATION
            ? gt`Machines could not be listed just now.`
            : effectiveDestination === AUTO_DESTINATION && !anyLinkedAvailable
              ? gt`No linked machine can take this task right now.`
              : isLinkedDestination && chosenTarget === undefined
                ? gt`That machine is no longer listed.`
                : isLinkedDestination && chosenTarget?.reason
                  ? chosenTarget.reason
                  : isLinkedDestination && chosenProjectId === undefined
                    ? gt`Choose a project on ${{ machine: chosenTarget?.label ?? "" }}.`
                    : effectiveDestination !== AUTO_DESTINATION &&
                        targets.data !== null &&
                        providers.length === 0 &&
                        chosenTarget !== undefined &&
                        chosenTarget.reason === null
                      ? gt`No usable provider on ${{ machine: chosenTarget.label }}.`
                      : null;

  const launch = () => {
    if (launchDisabledReason !== null || submitting) return;
    const launchTarget = isLinkedDestination ? chosenTarget : undefined;
    if (isLinkedDestination && launchTarget === undefined) return;
    setSubmitting(true);
    const providerTarget =
      providerOverride === SERVER_DEFAULT || resolvedProvider === undefined
        ? {}
        : {
            providerInstanceId: resolvedProvider.providerInstanceId,
            ...(modelOverride === SERVER_DEFAULT || resolvedModel === undefined
              ? {}
              : { model: resolvedModel.id }),
          };
    void delegateTask({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        task: task.trim(),
        clientRequestId: requestId,
        // Only Auto places by itself; an explicit machine (this one included) is sent
        // as the exact destination it was picked as.
        target:
          effectiveDestination === AUTO_DESTINATION
            ? { placement: "auto" as const }
            : effectiveDestination === LOCAL_DESTINATION
              ? { environmentId: threadRef.environmentId, ...providerTarget }
              : {
                  environmentId: launchTarget!.environmentId,
                  ...(chosenProjectId === undefined ? {} : { projectId: chosenProjectId }),
                  ...providerTarget,
                },
      },
    }).then((result) => {
      setSubmitting(false);
      if (result._tag === "Failure") {
        if (isAtomCommandInterrupted(result)) return;
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not start the agent`,
            description: delegateTaskErrorMessage(error, gt),
          }),
        );
        return;
      }
      props.onLaunched(result.value, task.trim());
      props.onClose();
    });
  };

  const changeDestination = (value: string) => {
    setDestination(value);
    setProjectOverride(null);
    setProviderOverride(null);
    setModelOverride(null);
  };

  const targetSubline = (target: OrchestrationV2DelegationTarget) =>
    target.reason ??
    (target.busy ? gt`Busy, so this task will queue there until it frees up.` : null);

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !submitting) props.onClose();
      }}
    >
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            <T>Start an agent</T>
          </DialogTitle>
          <DialogDescription>
            <T>Runs as a subagent of this thread. Its result comes back here when it finishes.</T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-3">
            <div className="flex flex-col gap-1.5">
              <label htmlFor={taskFieldId} className="text-sm font-medium">
                <T>Task</T>
              </label>
              <Textarea
                id={taskFieldId}
                value={task}
                onChange={(event) => setTask(event.target.value)}
                placeholder={gt`What should this agent do?`}
                rows={4}
                autoFocus
              />
            </div>
            {targets.error !== null && effectiveDestination !== LOCAL_DESTINATION ? (
              <p role="alert" className="text-destructive text-sm">
                {targets.error}
              </p>
            ) : (
              <RadioGroup
                aria-label={gt`Machine to run on`}
                value={effectiveDestination}
                onValueChange={changeDestination}
              >
                <label className="flex items-start gap-2.5 text-sm has-data-disabled:text-muted-foreground">
                  <Radio
                    className="mt-0.5"
                    value={AUTO_DESTINATION}
                    disabled={loading || !anyLinkedAvailable}
                  />
                  <span className="flex min-w-0 flex-col gap-0.5">
                    <span className="font-medium">
                      <T>Automatic</T>
                    </span>
                    <span className="text-muted-foreground text-xs">
                      <T>
                        The least busy linked machine that can run this project, with this thread's
                        provider and model where available.
                      </T>
                    </span>
                  </span>
                </label>
                <label className="flex items-start gap-2.5 text-sm has-data-disabled:text-muted-foreground">
                  <Radio className="mt-0.5" value={LOCAL_DESTINATION} />
                  <span className="flex min-w-0 flex-col gap-0.5">
                    <span className="flex min-w-0 items-center gap-1.5 font-medium">
                      <EnvironmentMachineIcon
                        kind={machines.get(threadRef.environmentId) ?? "server"}
                        className="size-3.5 shrink-0"
                      />
                      <T>This machine</T>
                    </span>
                    <span className="text-muted-foreground text-xs">
                      {localTarget ? (
                        (targetSubline(localTarget) ?? (
                          <T>In this thread's project, beside this thread.</T>
                        ))
                      ) : (
                        <T>In this thread's project, beside this thread.</T>
                      )}
                    </span>
                  </span>
                </label>
                {linkedTargets.map((target) => (
                  <label
                    key={target.environmentId}
                    className="flex items-start gap-2.5 text-sm has-data-disabled:text-muted-foreground"
                  >
                    <Radio
                      className="mt-0.5"
                      value={target.environmentId}
                      disabled={target.reason !== null}
                    />
                    <span className="flex min-w-0 flex-col gap-0.5">
                      <span className="flex min-w-0 items-center gap-1.5 font-medium">
                        <EnvironmentMachineIcon
                          kind={machines.get(target.environmentId) ?? "server"}
                          className="size-3.5 shrink-0"
                        />
                        <span className="truncate">{target.label}</span>
                      </span>
                      {targetSubline(target) !== null ? (
                        <span className="text-muted-foreground text-xs">
                          {targetSubline(target)}
                        </span>
                      ) : null}
                    </span>
                  </label>
                ))}
              </RadioGroup>
            )}
            {loading ? (
              <p className="flex items-center gap-2 text-muted-foreground text-xs">
                <Spinner size="xs" /> <T>Looking up machines…</T>
              </p>
            ) : null}
            {isLinkedDestination && chosenTarget !== undefined ? (
              <div className="flex flex-col gap-1.5">
                <span className="text-xs font-medium text-muted-foreground">
                  <T>Project</T>
                </span>
                <Select
                  value={chosenProjectId ?? null}
                  disabled={chosenTarget.projects.length === 0}
                  onValueChange={(value) => {
                    if (value) setProjectOverride(value as ProjectId);
                  }}
                >
                  <SelectTrigger size="sm" aria-label={gt`Project`}>
                    <SelectValue>
                      {chosenTarget.projects.find((entry) => entry.projectId === chosenProjectId)
                        ?.title ??
                        (chosenTarget.projects.length === 0
                          ? gt`No project there can take this task yet.`
                          : gt`Choose`)}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup alignItemWithTrigger={false}>
                    {chosenTarget.projects.map((entry) => (
                      <SelectItem key={entry.projectId} value={entry.projectId}>
                        {entry.title}
                        {entry.matchesParentRepo ? (
                          <span className="text-muted-foreground">{gt`(same project there)`}</span>
                        ) : null}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
            ) : null}
            {effectiveDestination !== AUTO_DESTINATION ? (
              <div className="flex flex-wrap items-end gap-2">
                <div className="flex min-w-40 flex-1 flex-col gap-1.5">
                  <span className="text-xs font-medium text-muted-foreground">
                    <T>Provider</T>
                  </span>
                  <Select
                    value={
                      providerOverride === SERVER_DEFAULT
                        ? SERVER_DEFAULT
                        : (resolvedProvider?.providerInstanceId ?? null)
                    }
                    disabled={providers.length === 0}
                    onValueChange={(value) => {
                      if (value) {
                        setProviderOverride(value);
                        setModelOverride(null);
                      }
                    }}
                  >
                    <SelectTrigger size="sm" aria-label={gt`Provider`}>
                      <SelectValue>
                        {providerOverride === SERVER_DEFAULT
                          ? gt`Server default`
                          : (resolvedProvider?.displayName ??
                            (providers.length === 0
                              ? loading
                                ? gt`Looking up machines…`
                                : gt`No usable provider`
                              : gt`Choose`))}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup alignItemWithTrigger={false}>
                      <SelectItem value={SERVER_DEFAULT}>
                        <T>Server default</T>
                      </SelectItem>
                      {providers.map((entry) => (
                        <SelectItem key={entry.providerInstanceId} value={entry.providerInstanceId}>
                          {entry.displayName ?? entry.providerInstanceId}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
                {providerOverride !== SERVER_DEFAULT ? (
                  <div className="flex min-w-40 flex-1 flex-col gap-1.5">
                    <span className="text-xs font-medium text-muted-foreground">
                      <T>Model</T>
                    </span>
                    <Select
                      value={
                        modelOverride === SERVER_DEFAULT
                          ? SERVER_DEFAULT
                          : (resolvedModel?.id ?? null)
                      }
                      disabled={resolvedProvider === undefined || models.length === 0}
                      onValueChange={(value) => {
                        if (value) setModelOverride(value);
                      }}
                    >
                      <SelectTrigger size="sm" aria-label={gt`Model`}>
                        <SelectValue>
                          {modelOverride === SERVER_DEFAULT
                            ? gt`Server default`
                            : (resolvedModel?.name ?? gt`Default`)}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectPopup alignItemWithTrigger={false}>
                        <SelectItem value={SERVER_DEFAULT}>
                          <T>Server default</T>
                        </SelectItem>
                        {models.map((entry) => (
                          <SelectItem key={entry.id} value={entry.id}>
                            {entry.name}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  </div>
                ) : null}
              </div>
            ) : null}
            {launchDisabledReason !== null ? (
              <p className="text-muted-foreground text-xs">{launchDisabledReason}</p>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={props.onClose} disabled={submitting}>
            <T>Cancel</T>
          </Button>
          <Button size="sm" disabled={launchDisabledReason !== null} onClick={launch}>
            {submitting ? <Spinner size="xs" /> : null}
            <T>Start agent</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
