import { View } from "react-native";
import type { ModelSelection, ProviderDriverKind } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import {
  buildTraitsTriggerDisplay,
  getPromptControlledTraits,
  selectableProviderOptionChoices,
} from "@t3tools/client-runtime/model-traits";
import type { ModelOption } from "../lib/modelOptions";
import { resolveProviderOptionDescriptors } from "../lib/providerOptions";
import { AppText as Text } from "./ui/AppText";
import { ComposerInlineControl } from "./ComposerToolbar";
import { ProviderIcon, ProviderInstanceIcon, providerInstanceNameLabel } from "./ProviderIcon";

export function ComposerModelControl(props: {
  readonly modelOption: ModelOption | null;
  readonly selection: ModelSelection | null;
  readonly provider: ProviderDriverKind | undefined;
  readonly reportedSelection?: ModelSelection | null | undefined;
  readonly prompt: string;
  readonly surfaceColor: string;
  readonly disabled?: boolean;
  readonly size?: "regular" | "large";
  readonly iconOnly?: boolean;
  readonly onPress: () => void;
  readonly onOpenHarness: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const descriptors = resolveProviderOptionDescriptors({
    capabilities: props.modelOption?.capabilities,
    selections: props.selection?.options,
  });
  const promptTraits = getPromptControlledTraits(descriptors, props.prompt);
  const summary = props.provider
    ? buildTraitsTriggerDisplay(
        {
          descriptors,
          primarySelectDescriptorId: promptTraits.primarySelectDescriptor?.id ?? null,
          ultrathinkPromptControlled: promptTraits.ultrathinkPromptControlled,
          modelSelection: props.selection,
          reportedModelSelection: props.reportedSelection,
        },
        m,
      ).label
    : "";
  const badge = props.modelOption?.providerBadge;
  const label = props.modelOption?.label ?? props.selection?.model ?? gt`Choose model`;
  const providerNameLabel = badge
    ? providerInstanceNameLabel({
        provider: props.modelOption?.providerDriver,
        iconUrl: props.modelOption?.providerIconUrl,
        displayName: badge.displayName,
        showBadge: badge.showBadge,
      })
    : null;
  const hasSettings = descriptors.some(
    (descriptor) =>
      descriptor.type === "boolean" || selectableProviderOptionChoices(descriptor).length > 0,
  );
  const shortLabel = props.modelOption?.shortName ?? label;
  return (
    <View className="min-w-0 shrink flex-row items-center">
      <View className={props.iconOnly ? "shrink-0" : "min-w-0 shrink"}>
        <ComposerInlineControl
          accessibilityLabel={[gt`Choose model`, label, badge?.showBadge ? badge.displayName : null]
            .filter(Boolean)
            .join(", ")}
          size={props.size}
          disabled={props.disabled}
          emphasized
          renderIcon={(size) =>
            badge?.showBadge ? (
              <ProviderInstanceIcon
                iconUrl={props.modelOption?.providerIconUrl}
                provider={props.modelOption?.providerDriver}
                displayName={badge.displayName}
                accentColor={badge.accentColor}
                showBadge
                surfaceColor={props.surfaceColor}
                size={size}
              />
            ) : (
              <ProviderIcon
                iconUrl={props.modelOption?.providerIconUrl}
                provider={props.modelOption?.providerDriver}
                size={size}
              />
            )
          }
          label={providerNameLabel ?? shortLabel}
          labelEllipsizeMode={providerNameLabel ? "middle" : undefined}
          iconOnly={props.iconOnly}
          suffixWidth={providerNameLabel ? 96 : undefined}
          suffix={
            providerNameLabel ? (
              <Text
                className={
                  props.size === "large"
                    ? "text-sm text-foreground-muted"
                    : "text-xs text-foreground-muted"
                }
                numberOfLines={1}
              >
                {shortLabel}
              </Text>
            ) : undefined
          }
          maxWidth="100%"
          onPress={props.onPress}
          showChevron={!props.iconOnly || !hasSettings}
        />
      </View>
      {hasSettings ? (
        <ComposerInlineControl
          accessibilityLabel={[gt`Harness settings`, summary].filter(Boolean).join(", ")}
          disabled={props.disabled}
          {...(props.iconOnly ? { icon: "slider.horizontal.3" as const } : {})}
          iconOnly={props.iconOnly}
          showChevron={false}
          label={summary || gt`Harness settings`}
          size={props.size}
          maxWidth={props.size === "large" ? 136 : 116}
          onPress={props.onOpenHarness}
        />
      ) : null}
    </View>
  );
}
