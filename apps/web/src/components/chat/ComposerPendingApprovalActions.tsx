import {
  type ProviderApprovalDecision,
  type ProviderApprovalOption,
  type RuntimeRequestId,
} from "@t3tools/contracts";
import { msg, useGT, useMessages } from "gt-react";
import { memo } from "react";
import { EllipsisIcon, TriangleAlertIcon } from "lucide-react";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { composerFloatingLayerProps } from "./composerEventScope";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import type { MessageResolver, Unresolved } from "~/i18n/messages";

interface ComposerPendingApprovalActionsProps {
  requestId: RuntimeRequestId;
  isResponding: boolean;
  canRespond: boolean;
  disabled?: boolean;
  options?: ReadonlyArray<ProviderApprovalOption> | undefined;
  onRespondToApproval: (
    requestId: RuntimeRequestId,
    decision: ProviderApprovalDecision,
  ) => Promise<unknown>;
}

const ALLOW = msg({ context: "button, let the agent do this one thing" })`Allow`;
const ALLOW_ONCE = msg({
  context: "button, let the agent do this one thing, and ask again later",
})`Allow once`;
const ALLOW_THIS_SESSION = msg({
  context: "button, let the agent do this until the session ends",
})`Allow for this session`;
const DENY = msg({ context: "button, refuse what the agent asked to do" })`Deny`;
const DENY_AND_STOP = msg({ context: "button, refuse and stop the agent's run" })`Deny and stop`;

const DEFAULT_APPROVAL_OPTIONS = [
  { decision: "cancel", label: DENY_AND_STOP },
  { decision: "decline", label: DENY },
  { decision: "acceptForSession", label: ALLOW_THIS_SESSION },
  { decision: "accept", label: ALLOW_ONCE },
] satisfies ReadonlyArray<Unresolved<ProviderApprovalOption>>;

/**
 * Providers send these words as their labels. They read as plain choices here; any other
 * label (for example "Always allow Safari") is the provider's own wording and stays as it is.
 */
function plainApprovalLabel(
  option: ProviderApprovalOption,
  asksAgainLater: boolean,
  resolve: MessageResolver,
): string {
  if (option.decision === "accept" && option.label === "Approve") {
    return resolve(asksAgainLater ? ALLOW_ONCE : ALLOW);
  }
  if (option.decision === "decline" && option.label === "Decline") return resolve(DENY);
  if (option.decision === "cancel" && option.label === "Cancel") return resolve(DENY_AND_STOP);
  if (
    option.decision === "acceptForSession" &&
    (option.label === "Always allow this session" || option.label === "Allow for this session")
  ) {
    return resolve(ALLOW_THIS_SESSION);
  }
  return option.label;
}

export const ComposerPendingApprovalActions = memo(function ComposerPendingApprovalActions({
  requestId,
  isResponding,
  canRespond,
  disabled = false,
  options: providerOptions,
  onRespondToApproval,
}: ComposerPendingApprovalActionsProps) {
  const gt = useGT();
  const m = useMessages();
  const asksAgainLater =
    providerOptions?.some(
      (option) => option.decision === "acceptForSession" || option.decision === "acceptAlways",
    ) ?? true;
  const options: ReadonlyArray<ProviderApprovalOption> = providerOptions
    ? providerOptions.map((option) => ({
        ...option,
        label: plainApprovalLabel(option, asksAgainLater, m),
      }))
    : DEFAULT_APPROVAL_OPTIONS.map((option) => ({ ...option, label: m(option.label) }));
  const primaryOptions = options.filter(
    (option) => option.decision === "decline" || option.decision === "accept",
  );
  const moreOptions = options.filter(
    (option) => option.decision !== "decline" && option.decision !== "accept",
  );

  return (
    <>
      {primaryOptions.map((option) => {
        const buttonProps = {
          disabled: disabled || isResponding || !canRespond,
          "aria-description": option.warning,
          onClick: () => {
            if (!disabled && !isResponding && canRespond) {
              void onRespondToApproval(requestId, option.decision);
            }
          },
        };
        const content = (
          <>
            {option.warning ? <TriangleAlertIcon className="size-3 shrink-0" /> : null}
            <span>{option.label}</span>
          </>
        );
        const button = (
          <Button
            key={option.decision}
            {...buttonProps}
            size="sm-multiline"
            variant={option.decision === "accept" ? "default" : "outline"}
          >
            {content}
          </Button>
        );
        return option.warning ? (
          <SharedTooltipTrigger key={option.decision} render={button} label={option.warning} />
        ) : (
          button
        );
      })}
      {moreOptions.length > 0 ? (
        <Menu>
          <MenuTrigger
            disabled={disabled || isResponding || !canRespond}
            render={
              <Button size="icon-sm" variant="outline" aria-label={gt`More approval options`} />
            }
          >
            <EllipsisIcon />
          </MenuTrigger>
          <MenuPopup {...composerFloatingLayerProps} side="top" align="end" width="content">
            {moreOptions.map((option) => {
              const item = (
                <MenuItem
                  key={option.decision}
                  disabled={disabled || isResponding || !canRespond}
                  aria-description={option.warning}
                  onClick={() => {
                    if (!disabled && !isResponding && canRespond)
                      void onRespondToApproval(requestId, option.decision);
                  }}
                >
                  {option.warning ? <TriangleAlertIcon className="size-3 text-warning" /> : null}
                  <span className="min-w-0 whitespace-normal wrap-break-word">{option.label}</span>
                </MenuItem>
              );
              return option.warning ? (
                <SharedTooltipTrigger key={option.decision} render={item} label={option.warning} />
              ) : (
                item
              );
            })}
          </MenuPopup>
        </Menu>
      ) : null}
    </>
  );
});
