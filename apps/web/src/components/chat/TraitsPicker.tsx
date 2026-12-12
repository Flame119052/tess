import {
  buildTraitsTriggerDisplay,
  getDescriptorStringValue,
  getTraitSelectChange,
  resetProviderOptions,
  selectableProviderOptionChoices,
  isReasoningSelect,
} from "@t3tools/client-runtime/model-traits";
import {
  type ModelSelection,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ProviderOptionDescriptor,
  type ProviderOptionSelection,
  type ScopedThreadRef,
  type ServerProviderModel,
} from "@t3tools/contracts";
import {
  changeProviderOption,
  getProviderOptionCurrentValue,
  getProviderOptionCurrentLabel,
  getProviderOptionDescriptors,
  isClaudeUltrathinkPrompt,
  resolveSelectableModel,
} from "@t3tools/shared/model";
import { msg, T, useGT, useMessages, type Msg } from "gt-react";
import { memo, useRef, type ReactNode } from "react";
import { GaugeIcon, RotateCcwIcon } from "lucide-react";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuCheckboxItem,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
  MenuSeparator as MenuDivider,
  MenuTrigger,
} from "../ui/menu";
import { useComposerDraftStore, DraftId } from "../../composerDraftStore";
import { getProviderModelCapabilities, keepsUnavailableModelOptions } from "../../providerModels";
import { m, type MessageResolver } from "~/i18n/messages";
import { cn } from "~/lib/utils";
import { ComposerControl, ComposerControlIcon, type ComposerControlSize } from "./ComposerControl";
import { takeOpenTarget, useComposerMenuProps } from "./composerEventScope";
import { useComposerMenuState } from "./useComposerMenuState";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

type ProviderOptions = ReadonlyArray<ProviderOptionSelection>;

/**
 * All the picker reads from the prompt while rendering. Passing this instead of
 * the prompt keeps the picker from re-rendering on every keystroke.
 */
export type PromptUltrathink = "none" | "prefix" | "body";

export function readPromptUltrathink(prompt: string): PromptUltrathink {
  if (!isClaudeUltrathinkPrompt(prompt)) return "none";
  return isClaudeUltrathinkPrompt(prompt.replace(/^Ultrathink:\s*/i, "")) ? "body" : "prefix";
}

const SAVED_OPTION_LABELS: Readonly<Record<string, string | Msg>> = {
  agent: msg({ context: "model option name" })`Agent`,
  effort: msg({ context: "model option name" })`Effort`,
  reasoningEffort: msg("Reasoning effort"),
  variant: msg({ context: "model option name" })`Reasoning`,
};

function savedOptionLabel(id: string, resolve: MessageResolver): string {
  const saved = SAVED_OPTION_LABELS[id];
  return saved !== undefined
    ? resolve(saved)
    : id
        .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
        .replace(/^./, (character) => character.toUpperCase());
}

function buildUnavailableModelOptionDescriptors(
  selections: ProviderOptions | null | undefined,
  resolve: MessageResolver,
): ReadonlyArray<ProviderOptionDescriptor> {
  return (selections ?? []).map((selection) =>
    typeof selection.value === "boolean"
      ? {
          id: selection.id,
          label: savedOptionLabel(selection.id, resolve),
          type: "boolean" as const,
          currentValue: selection.value,
        }
      : {
          id: selection.id,
          label: savedOptionLabel(selection.id, resolve),
          type: "select" as const,
          options: [{ id: selection.value, label: selection.value }],
          currentValue: selection.value,
        },
  );
}

type TraitsPersistence =
  | {
      threadRef?: ScopedThreadRef;
      draftId?: DraftId;
      /** Runs after a change is written to the draft. */
      onDraftModelOptionsChange?: () => void;
      onModelOptionsChange?: never;
    }
  | {
      threadRef?: undefined;
      onDraftModelOptionsChange?: never;
      onModelOptionsChange: (nextOptions: ProviderOptions | undefined) => void;
    };

function getSelectedTraits(
  provider: ProviderDriverKind,
  models: ReadonlyArray<ServerProviderModel>,
  model: string | null | undefined,
  promptUltrathink: PromptUltrathink,
  modelOptions: ProviderOptions | null | undefined,
  allowPromptInjectedEffort: boolean,
  includePlanAgent: boolean | undefined,
  resolve: MessageResolver = m,
) {
  const caps = getProviderModelCapabilities(models, model, provider, includePlanAgent);
  const modelIsUnavailable =
    keepsUnavailableModelOptions(provider, model) &&
    resolveSelectableModel(provider, model, models) === null;
  const descriptors = modelIsUnavailable
    ? buildUnavailableModelOptionDescriptors(
        includePlanAgent
          ? modelOptions
          : modelOptions?.filter((option) => option.id !== "agent" || option.value !== "plan"),
        resolve,
      )
    : getProviderOptionDescriptors({
        caps,
        selections: modelOptions,
      });
  const selectDescriptors = descriptors.filter(
    (descriptor): descriptor is Extract<ProviderOptionDescriptor, { type: "select" }> =>
      descriptor.type === "select",
  );
  const booleanDescriptors = descriptors.filter(
    (descriptor): descriptor is Extract<ProviderOptionDescriptor, { type: "boolean" }> =>
      descriptor.type === "boolean",
  );
  const primarySelectDescriptor = selectDescriptors[0] ?? null;
  const contextWindowDescriptor =
    selectDescriptors.find((descriptor) => descriptor.id === "contextWindow") ?? null;
  const agentDescriptor = selectDescriptors.find((descriptor) => descriptor.id === "agent") ?? null;
  const fastModeDescriptor =
    booleanDescriptors.find((descriptor) => descriptor.id === "fastMode") ?? null;
  const thinkingDescriptor =
    booleanDescriptors.find((descriptor) => descriptor.id === "thinking") ?? null;

  const ultrathinkPromptControlled =
    allowPromptInjectedEffort &&
    (primarySelectDescriptor?.promptInjectedValues?.length ?? 0) > 0 &&
    promptUltrathink !== "none";
  const ultrathinkInBodyText = ultrathinkPromptControlled && promptUltrathink === "body";
  const effort =
    (ultrathinkPromptControlled
      ? "ultrathink"
      : getDescriptorStringValue(primarySelectDescriptor)) ?? null;
  const thinkingEnabled =
    typeof thinkingDescriptor?.currentValue === "boolean" ? thinkingDescriptor.currentValue : null;
  const contextWindow = getDescriptorStringValue(contextWindowDescriptor);
  const selectedAgent = getDescriptorStringValue(agentDescriptor);
  const selectedAgentLabel = agentDescriptor
    ? getProviderOptionCurrentLabel(agentDescriptor)
    : null;

  return {
    caps,
    modelOptions,
    descriptors,
    selectDescriptors,
    booleanDescriptors,
    primarySelectDescriptor,
    contextWindowDescriptor,
    agentDescriptor,
    fastModeDescriptor,
    thinkingDescriptor,
    effort,
    thinkingEnabled,
    contextWindow,
    ultrathinkPromptControlled,
    ultrathinkInBodyText,
    selectedAgent,
    selectedAgentLabel,
    modelIsUnavailable,
  };
}

export function getTraitsSectionVisibility(input: {
  provider: ProviderDriverKind;
  models: ReadonlyArray<ServerProviderModel>;
  model: string | null | undefined;
  promptUltrathink?: PromptUltrathink | undefined;
  modelOptions?: ProviderOptions | null | undefined;
  allowPromptInjectedEffort?: boolean;
  includePlanAgent?: boolean | undefined;
  resolve?: MessageResolver;
}) {
  const selected = getSelectedTraits(
    input.provider,
    input.models,
    input.model,
    input.promptUltrathink ?? "none",
    input.modelOptions,
    input.allowPromptInjectedEffort ?? true,
    input.includePlanAgent,
    input.resolve,
  );

  const showEffort = selected.primarySelectDescriptor !== null;
  const showThinking = selected.thinkingDescriptor !== null;
  const showFastMode = selected.fastModeDescriptor !== null;
  const showContextWindow = selected.contextWindowDescriptor !== null;
  const showAgent = selected.agentDescriptor !== null;

  return {
    ...selected,
    showEffort,
    showThinking,
    showFastMode,
    showContextWindow,
    showAgent,
    hasAnyControls:
      selected.booleanDescriptors.length > 0 ||
      selected.selectDescriptors.some(
        (descriptor) => selectableProviderOptionChoices(descriptor).length > 0,
      ),
  };
}

/**
 * `modelOptions` must already carry the composer's implicit defaults (see
 * `withImplicitFastModeDefault`) so the persisted selection matches what the
 * picker would write.
 */
export function getReasoningTraitStep(input: {
  provider: ProviderDriverKind;
  instanceId: ProviderInstanceId;
  model: string;
  models: ReadonlyArray<ServerProviderModel>;
  modelOptions: ProviderOptions | undefined;
  reportedModelSelection: ModelSelection | null | undefined;
  prompt: string;
  includePlanAgent?: boolean | undefined;
  direction: 1 | -1;
}) {
  const selected = getSelectedTraits(
    input.provider,
    input.models,
    input.model,
    readPromptUltrathink(input.prompt),
    input.modelOptions,
    true,
    input.includePlanAgent,
  );
  if (selected.modelIsUnavailable || selected.ultrathinkInBodyText) return null;
  const descriptor = selected.selectDescriptors.find(isReasoningSelect);
  const choices = descriptor ? selectableProviderOptionChoices(descriptor) : [];
  if (!descriptor || choices.length < 2) return null;
  const isPrimary = descriptor.id === selected.primarySelectDescriptor?.id;
  const current =
    isPrimary && selected.ultrathinkPromptControlled
      ? "ultrathink"
      : getDescriptorStringValue(
          descriptor,
          { instanceId: input.instanceId, model: input.model, options: input.modelOptions ?? [] },
          input.reportedModelSelection,
        );
  // Walk the full catalog order so a typed Ultrathink keeps its place, then land on a pickable level.
  const ordered = input.direction > 0 ? descriptor.options : descriptor.options.toReversed();
  const position =
    [current, getDescriptorStringValue(descriptor)]
      .map((value) => ordered.findIndex((option) => option.id === value))
      .find((index) => index >= 0) ?? -1;
  const next = [...ordered.slice(position + 1), ...ordered.slice(0, Math.max(position, 0))].find(
    (option) => choices.includes(option),
  );
  const change = next && getTraitSelectChange(selected, descriptor, input.prompt, next.id);
  return change?.modelOptions ? { prompt: change.prompt, modelOptions: change.modelOptions } : null;
}

export interface TraitsMenuContentProps {
  provider: ProviderDriverKind;
  instanceId?: ProviderInstanceId;
  models: ReadonlyArray<ServerProviderModel>;
  model: string | null | undefined;
  promptUltrathink?: PromptUltrathink | undefined;
  /** Receives an edit of the live prompt; the picker never holds the prompt text itself. */
  onPromptEdit?: (edit: (prompt: string) => string) => void;
  modelOptions?: ProviderOptions | null | undefined;
  reportedModelSelection?: ModelSelection | null | undefined;
  allowPromptInjectedEffort?: boolean;
  includePlanAgent?: boolean | undefined;
  triggerClassName?: string;
}

export type TraitsSelectionInput = TraitsMenuContentProps & TraitsPersistence;

/** The model's traits with their shown values, and writers that persist a change. */
export function useTraitsSelection({
  provider,
  instanceId,
  models,
  model,
  promptUltrathink,
  onPromptEdit,
  modelOptions,
  reportedModelSelection,
  allowPromptInjectedEffort = true,
  includePlanAgent,
  triggerClassName: _triggerClassName,
  ...persistence
}: TraitsSelectionInput) {
  const modelSelection =
    instanceId && model ? { instanceId, model, options: modelOptions ?? [] } : null;
  const setProviderModelOptions = useComposerDraftStore((store) => store.setProviderModelOptions);
  const resolve = useMessages();
  const updateModelOptions = (nextOptions: ProviderOptions | undefined) => {
    if ("onModelOptionsChange" in persistence) {
      persistence.onModelOptionsChange(nextOptions);
      return;
    }
    const threadTarget = persistence.threadRef ?? persistence.draftId;
    if (!threadTarget) {
      return;
    }
    setProviderModelOptions(threadTarget, provider, nextOptions, {
      ...(instanceId ? { instanceId } : {}),
      model,
      persistSticky: true,
    });
    persistence.onDraftModelOptionsChange?.();
  };
  const selected = getTraitsSectionVisibility({
    provider,
    models,
    model,
    promptUltrathink,
    modelOptions,
    allowPromptInjectedEffort,
    includePlanAgent,
    resolve,
  });
  return {
    ...selected,
    /** The option a select shows, where an Ultrathink prompt owns the primary select. */
    selectValue: (descriptor: Extract<ProviderOptionDescriptor, { type: "select" }>) =>
      selected.ultrathinkPromptControlled && descriptor.id === selected.primarySelectDescriptor?.id
        ? "ultrathink"
        : (getDescriptorStringValue(descriptor, modelSelection, reportedModelSelection) ?? ""),
    currentLabel: (descriptor: ProviderOptionDescriptor) =>
      getProviderOptionCurrentLabel(descriptor, modelSelection, reportedModelSelection),
    changeSelect: (
      descriptor: Extract<ProviderOptionDescriptor, { type: "select" }>,
      value: string,
    ) => {
      // Whether a pick applies, and the options it writes, do not depend on the prompt text.
      const change = getTraitSelectChange(selected, descriptor, "", value);
      if (!change) return;
      onPromptEdit?.(
        (prompt) => getTraitSelectChange(selected, descriptor, prompt, value)?.prompt ?? prompt,
      );
      updateModelOptions(change.modelOptions);
    },
    booleanValue: (descriptor: Extract<ProviderOptionDescriptor, { type: "boolean" }>) =>
      getProviderOptionCurrentValue(descriptor, modelSelection, reportedModelSelection) === true,
    changeBoolean: (id: string, value: boolean) => {
      const next = changeProviderOption(selected.descriptors, modelOptions, { id, value });
      if (next) updateModelOptions(next);
    },
    reset: () => {
      if (selected.ultrathinkPromptControlled && !selected.ultrathinkInBodyText) {
        onPromptEdit?.((prompt) => prompt.replace(/^Ultrathink:\s*/i, ""));
      }
      updateModelOptions(
        resetProviderOptions(selected.caps, modelSelection, reportedModelSelection),
      );
    },
  };
}

export const ULTRATHINK_IN_BODY_NOTE = msg(
  'Your prompt contains "ultrathink" in the text. Remove it to change this option.',
);

const TraitsMenuContent = memo(function TraitsMenuContentImpl({
  compact,
  ...props
}: TraitsSelectionInput & { compact: boolean }) {
  const traits = useTraitsSelection(props);
  const resolve = useMessages();
  const {
    descriptors,
    selectDescriptors,
    booleanDescriptors,
    primarySelectDescriptor,
    ultrathinkInBodyText,
    hasAnyControls,
    modelIsUnavailable,
  } = traits;

  if (!hasAnyControls) {
    return null;
  }

  if (modelIsUnavailable) {
    return (
      <>
        {descriptors.map((descriptor, index) => {
          const value = traits.currentLabel(descriptor);
          if (!value) return null;
          return (
            <div key={descriptor.id}>
              {index > 0 ? <MenuDivider /> : null}
              <MenuGroup>
                <div className="px-2 pt-1.5 pb-1 font-medium text-muted-foreground text-xs">
                  {descriptor.label}
                </div>
                <div className="px-2 pb-1.5 text-muted-foreground/80 text-xs">{value}</div>
              </MenuGroup>
            </div>
          );
        })}
      </>
    );
  }

  return (
    <>
      {selectDescriptors
        .filter((descriptor) => selectableProviderOptionChoices(descriptor).length > 0)
        .map((descriptor, index) => (
          <div key={descriptor.id}>
            {index > 0 ? <MenuDivider /> : null}
            <MenuGroup>
              <MenuGroupLabel>{descriptor.label}</MenuGroupLabel>
              {ultrathinkInBodyText && descriptor.id === primarySelectDescriptor?.id ? (
                <div className="px-2 pb-1.5 text-muted-foreground/80 text-xs">
                  {resolve(ULTRATHINK_IN_BODY_NOTE)}
                </div>
              ) : null}
              <MenuRadioGroup
                aria-label={descriptor.label}
                data-harness-reasoning={isReasoningSelect(descriptor) || undefined}
                value={traits.selectValue(descriptor)}
                onValueChange={(value) => traits.changeSelect(descriptor, value)}
              >
                {selectableProviderOptionChoices(descriptor).map((option) => (
                  <MenuRadioItem
                    key={option.id}
                    value={option.id}
                    closeOnClick
                    title={compact ? option.description : undefined}
                    aria-description={compact ? option.description : undefined}
                    disabled={ultrathinkInBodyText && descriptor.id === primarySelectDescriptor?.id}
                  >
                    <span className="flex min-w-0 items-center gap-3">
                      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <span className="truncate">{option.label}</span>
                        {!compact && option.description ? (
                          <span className="max-w-56 text-pretty text-xs text-muted-foreground">
                            {option.description}
                          </span>
                        ) : null}
                      </span>
                      {option.isDefault && traits.selectValue(descriptor) !== option.id ? (
                        <span className="text-xs text-muted-foreground">
                          <T context="the default option in a list">Default</T>
                        </span>
                      ) : null}
                      <MenuRadioItemIndicator />
                    </span>
                  </MenuRadioItem>
                ))}
              </MenuRadioGroup>
            </MenuGroup>
          </div>
        ))}
      {booleanDescriptors.length > 0 && selectDescriptors.length > 0 ? <MenuDivider /> : null}
      {booleanDescriptors.map((descriptor) => (
        <MenuCheckboxItem
          key={descriptor.id}
          checked={traits.booleanValue(descriptor)}
          onCheckedChange={(value) => traits.changeBoolean(descriptor.id, value)}
          variant="switch"
          closeOnClick={false}
        >
          {descriptor.label}
        </MenuCheckboxItem>
      ))}
      <MenuDivider />
      <MenuItem onClick={traits.reset}>
        <RotateCcwIcon aria-hidden />
        <T>Reset to defaults</T>
      </MenuItem>
    </>
  );
});

export const TraitsPicker = memo(function TraitsPicker({
  size = "sm",
  hidden = false,
  disabled = false,
  composer,
  ...props
}: TraitsSelectionInput & {
  size?: ComposerControlSize;
  hidden?: boolean;
  disabled?: boolean;
  composer?: { readonly summary: ReactNode };
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const menuProps = useComposerMenuProps();
  const [isMenuOpen, setIsMenuOpen] = useComposerMenuState(hidden || disabled);
  const traits = useTraitsSelection(props);
  const resolve = useMessages();
  const gt = useGT();
  if (!traits.hasAnyControls) {
    return null;
  }
  const { label: triggerLabel } = buildTraitsTriggerDisplay(
    {
      descriptors: traits.descriptors,
      primarySelectDescriptorId: traits.primarySelectDescriptor?.id ?? null,
      ultrathinkPromptControlled: traits.ultrathinkPromptControlled,
      modelSelection:
        props.instanceId && props.model
          ? { instanceId: props.instanceId, model: props.model, options: props.modelOptions ?? [] }
          : null,
      reportedModelSelection: props.reportedModelSelection,
    },
    resolve,
  );
  const title = gt`Harness settings`;
  const accessibleLabel = [title, triggerLabel].filter(Boolean).join(", ");

  return (
    <Menu
      open={isMenuOpen}
      onOpenChangeComplete={(open) => {
        if (takeOpenTarget(trigger.current) !== "effort" || !open) return;
        const id = trigger.current?.getAttribute("aria-controls");
        const menu = id ? document.getElementById(id) : null;
        const selected =
          menu?.querySelector<HTMLElement>("[data-harness-reasoning] [aria-checked=true]") ??
          menu?.querySelector<HTMLElement>(
            "[aria-checked=true], [role=menuitemradio], [role=menuitemcheckbox]",
          );
        selected?.focus();
      }}
      onOpenChange={(open) => {
        setIsMenuOpen(open && !disabled);
      }}
    >
      <SharedTooltipTrigger
        render={
          <MenuTrigger
            render={
              <ComposerControl
                ref={trigger}
                disabled={disabled}
                aria-label={accessibleLabel}
                data-composer-shortcut={composer ? "composer.effort" : undefined}
                size={size}
                className={cn(
                  "min-w-0 max-w-40 shrink justify-start overflow-hidden whitespace-nowrap data-popup-open:bg-accent data-popup-open:text-foreground sm:max-w-48",
                  composer &&
                    "group/harness -ms-1 shrink-0 px-1.5 text-muted-foreground hover:text-foreground",
                  props.triggerClassName,
                )}
              />
            }
          />
        }
        label={accessibleLabel}
      >
        {composer ? null : <ComposerControlIcon icon={GaugeIcon} size={size} />}
        {composer?.summary ?? (
          <span data-composer-control-label className="min-w-0 truncate">
            {triggerLabel || title}
          </span>
        )}
      </SharedTooltipTrigger>
      <MenuPopup
        {...(composer ? menuProps : {})}
        align="start"
        side={composer ? "top" : "bottom"}
        aria-label={title}
        className={composer ? "w-48" : undefined}
      >
        <TraitsMenuContent {...props} compact={Boolean(composer)} />
      </MenuPopup>
    </Menu>
  );
});
