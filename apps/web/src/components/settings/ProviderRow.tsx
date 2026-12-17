import {
  AuthProvidersManageScope,
  type EnvironmentId,
  type ProviderDriverKind,
} from "@t3tools/contracts";
import { ChevronRightIcon } from "lucide-react";
import { useGT } from "gt-react";
import type { KeyboardEvent, ReactNode } from "react";

import { cn } from "../../lib/utils";
import { useEnvironmentScopeDenied } from "../../state/session";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { Badge } from "../ui/badge";
import { CollapsibleTrigger } from "../ui/collapsible";
import { PROVIDER_STATUS_STYLES } from "./providerStatus";

/** The provider rows Settings → Providers and Usage share, so both read the same way. */

export type ProviderProblemKind =
  | "error"
  | "signedOut"
  | "notInstalled"
  | "notSetUp"
  | "warning"
  | "offline";

export function providerProblemDotClassName(kind: ProviderProblemKind | null): string {
  if (kind === null) return PROVIDER_STATUS_STYLES.ready.dot;
  if (kind === "error") return PROVIDER_STATUS_STYLES.error.dot;
  if (kind === "notSetUp") return PROVIDER_STATUS_STYLES.neutral.dot;
  return PROVIDER_STATUS_STYLES.warning.dot;
}

/** Up, Down, Home and End move between the rows inside the element this handles keys for. */
export function moveProviderRowFocus(event: KeyboardEvent<HTMLElement>) {
  const keys = ["ArrowDown", "ArrowUp", "Home", "End"];
  if (!keys.includes(event.key) || event.altKey || event.ctrlKey || event.metaKey) return;
  const target = event.target as HTMLElement;
  if (!target.matches("[data-provider-row-trigger]")) return;
  const triggers = [
    ...event.currentTarget.querySelectorAll<HTMLElement>("[data-provider-row-trigger]"),
  ];
  const index = triggers.indexOf(target);
  const next =
    event.key === "Home"
      ? triggers[0]
      : event.key === "End"
        ? triggers.at(-1)
        : triggers[index + (event.key === "ArrowDown" ? 1 : -1)];
  if (!next) return;
  event.preventDefault();
  next.focus();
}

export function ProviderRowTrigger({
  driver,
  label,
  acpRegistryAgentId,
  open,
  dotClassName,
  detail,
  trailing,
  direct,
}: {
  readonly driver: ProviderDriverKind | undefined;
  readonly label: string;
  readonly acpRegistryAgentId?: string | undefined;
  readonly open: boolean;
  readonly dotClassName: string;
  readonly detail: ReactNode;
  readonly trailing?: ReactNode;
  readonly direct?:
    | {
        readonly selected: boolean;
        readonly selectedRef: (element: HTMLElement | null) => void;
        readonly select: () => void;
      }
    | undefined;
}) {
  const className =
    "flex w-full min-w-0 items-center gap-3 px-3 py-2.5 text-left outline-none hover:bg-muted/25 focus-visible:bg-muted/25 sm:px-4";
  const content = (
    <>
      {driver === undefined ? (
        <span className="size-5 shrink-0" aria-hidden />
      ) : (
        <ProviderInstanceIcon
          driverKind={driver}
          displayName={label}
          acpRegistryAgentId={acpRegistryAgentId}
          className="size-5"
          iconClassName="size-4 text-foreground/80"
        />
      )}
      <span
        className={cn(
          "flex min-w-0 flex-1 flex-col gap-0.5",
          direct &&
            "@min-[20rem]/providers:@max-[48rem]/providers:flex-row @min-[20rem]/providers:@max-[48rem]/providers:items-center @min-[20rem]/providers:@max-[48rem]/providers:justify-between @min-[20rem]/providers:@max-[48rem]/providers:gap-2",
        )}
      >
        <span className="flex min-w-0 items-center gap-2">
          <span className="truncate text-sm font-medium text-foreground">{label}</span>
          <span className={cn("size-1.5 shrink-0 rounded-full", dotClassName)} aria-hidden />
          {!direct && trailing ? <span className="ms-auto flex shrink-0">{trailing}</span> : null}
        </span>
        <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
          {detail}
        </span>
      </span>
      {direct ? trailing : null}
    </>
  );
  if (direct) {
    return (
      <button
        type="button"
        data-provider-row-trigger
        data-provider-direct
        className={className}
        aria-current={direct.selected ? "true" : undefined}
        ref={direct.selected ? direct.selectedRef : undefined}
        onClick={direct.select}
      >
        {content}
      </button>
    );
  }
  return (
    <CollapsibleTrigger data-provider-row-trigger className={className}>
      <ChevronRightIcon
        aria-hidden
        className={cn("size-3.5 shrink-0 text-muted-foreground", open && "rotate-90")}
      />
      {content}
    </CollapsibleTrigger>
  );
}

export function ProviderProblemText({
  machine,
  kind,
  more,
}: {
  readonly machine: string | null;
  readonly kind: ProviderProblemKind;
  readonly more: number;
}) {
  const gt = useGT();
  const text =
    kind === "offline"
      ? gt`Offline`
      : kind === "signedOut"
        ? gt`Not signed in`
        : kind === "notInstalled"
          ? gt`Not installed`
          : kind === "notSetUp"
            ? gt`Not set up`
            : kind === "error"
              ? gt`Unavailable`
              : gt`Needs attention`;
  return (
    <span
      className={cn(
        "min-w-0 truncate",
        kind === "error"
          ? "text-destructive-foreground"
          : kind === "notSetUp"
            ? undefined
            : "text-warning-foreground",
      )}
    >
      {machine === null
        ? text
        : more > 0
          ? gt`${{ machine }}: ${{ problem: text }} · ${{ count: more }} more`
          : gt`${{ machine }}: ${{ problem: text }}`}
    </span>
  );
}

/** A machine's name in a row's details, saying so when this session may not manage its providers. */
export function ProviderMachineHeading({
  environmentId,
  label,
  offline = false,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly offline?: boolean;
}) {
  const gt = useGT();
  // Denied only once the host has answered, so a loading session shows no warning.
  const limited = useEnvironmentScopeDenied(environmentId, AuthProvidersManageScope);
  return (
    <div className="flex min-w-0 items-center gap-2 text-xs font-medium text-foreground/80">
      <span className="truncate">
        {label}
        {offline ? (
          <span className="font-normal text-muted-foreground"> · {gt`Offline`}</span>
        ) : null}
      </span>
      {limited ? (
        <Badge variant="outline" size="sm" className="shrink-0">
          {gt`Limited permissions`}
        </Badge>
      ) : null}
    </div>
  );
}
