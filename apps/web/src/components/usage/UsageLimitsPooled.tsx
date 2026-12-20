import { AuthProvidersManageScope } from "@t3tools/contracts";
import {
  CHATGPT_USAGE_URL,
  collectHttpQuotaSources,
  collectLimitAccounts,
  collectLimitPools,
  displayLimitWindows,
  setUsageLimitWindowShown,
  shownUsageLimitWindowKeys,
  type LimitAccount,
  type LimitPool,
  type LimitPoolMember,
  type LimitPoolWindow,
  paceRemainingPercent,
  remainingPercent,
  usageLimitDisplayPercent,
  usageWindowExhausted,
  type ResetCreditChoice,
} from "@t3tools/shared/usageLimits";
import { Link } from "@tanstack/react-router";
import { T, Var, useGT, useMessages, useLocale, plural, part } from "gt-react";
import type { Popover as PopoverPrimitive } from "@base-ui/react/popover";
import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import {
  ChevronRightIcon,
  ExternalLinkIcon,
  InfoIcon,
  Settings2Icon,
  TicketIcon,
} from "lucide-react";
import {
  createContext,
  type ReactNode,
  type RefObject,
  use,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { ensureLocalApi } from "../../localApi";
import {
  useClientSettings,
  usePrimarySettings,
  useUpdatePrimarySettings,
} from "../../hooks/useSettings";
import { useEnvironmentsWithScope } from "../../state/session";
import { cn } from "../../lib/utils";
import { formatFullTimestamp, formatUpcomingTimestamp } from "../../timestampFormat";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { providerClients } from "../settings/providerDriverMeta";
import { providerOverviewLabel } from "../settings/providerOverview.logic";
import { RedactedSensitiveText } from "../settings/RedactedSensitiveText";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { OpenAI } from "../Icons";
import { Popover, PopoverCreateHandle, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { PaceIcon, ResetCreditDialog, barColor, usePaceMark, useResetCredit } from "./UsageLimits";
import { LimitNotices } from "./UsageLimitsNotices";
import { actionableUsageAccessKeys, groupLimitNotices } from "./UsageLimitsNotices.logic";
import {
  collectExternalUsageLinks,
  collectLimitNoticeEntries,
  cursorUsageWindowDetails,
  type LimitNoticeEntry,
  formatDuration,
  formatResetsIn,
  resetCreditChoices,
} from "@t3tools/shared/usageLimitsCopy";

function providerLabelOf(driver: LimitAccount["driver"]): string {
  return providerClients.get(driver)?.label ?? String(driver);
}

function accountPlaces(account: LimitAccount): string | null {
  return (
    account.environments.map((environment) => environment.label).join(", ") || account.sourceLabel
  );
}

function accountPlan(account: LimitAccount): string | null {
  return account.plan?.trim().replace(/^[a-z]/, (letter) => letter.toUpperCase()) || null;
}

/**
 * The account's own name, or null when it only repeats the provider. Unnamed defaults arrive
 * qualified as "Provider · machine", which would put a machine where the account name belongs.
 */
function cleanAccountName(account: LimitAccount): string | null {
  const name = account.displayName ? providerOverviewLabel(account.displayName) : null;
  const provider = providerLabelOf(account.driver);
  if (!name || name.toLowerCase() === provider.toLowerCase()) return null;
  const places = accountPlaces(account);
  if (places && name === `${provider} · ${places}`) return null;
  return name;
}

function providerSettingsTarget(account: LimitAccount) {
  const redeem = account.redeem;
  if (redeem && "instanceId" in redeem.input) {
    return { environmentId: redeem.environmentId, instanceId: redeem.input.instanceId };
  }
  const environmentId = account.environments[0]?.environmentId ?? redeem?.environmentId;
  return environmentId === undefined ? null : { environmentId };
}

function AccountSettingsLink({ account }: { readonly account: LimitAccount }) {
  const gt = useGT();
  const target = providerSettingsTarget(account);
  if (target === null) return null;
  return (
    <Button
      size="icon-micro"
      variant="ghost-muted"
      aria-label={gt`Open in provider settings`}
      title={gt`Open in provider settings`}
      render={<Link to="/settings/providers" search={target} />}
    >
      <Settings2Icon className="size-3.5" aria-hidden />
    </Button>
  );
}

function AccountAvatar({
  account,
  className,
}: {
  readonly account: LimitAccount;
  readonly className?: string;
}) {
  return (
    <ProviderInstanceIcon
      driverKind={account.driver}
      displayName={cleanAccountName(account) ?? providerLabelOf(account.driver)}
      accentColor={account.accentColor}
      showBadge={cleanAccountName(account) !== null}
      indicatorBackground="var(--popover)"
      className={cn("size-5", className)}
      iconClassName="size-4 text-foreground/80"
    />
  );
}

function AccountName({
  account,
  className,
}: {
  readonly account: LimitAccount;
  readonly className?: string;
}) {
  const gt = useGT();
  const name = cleanAccountName(account);
  if (name) return <span className={className}>{name}</span>;
  const plan = accountPlan(account);
  if (plan) return <span className={className}>{plan}</span>;
  return <span className={className}>{gt`Default account`}</span>;
}

function Row({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <div className="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-x-3">
      <span className="text-muted-foreground">{label}</span>
      <span className="min-w-0 text-foreground tabular-nums">{children}</span>
    </div>
  );
}

function accountIsLimited(account: LimitAccount, now: number) {
  return account.limits.windows.some((window) => usageWindowExhausted(account.driver, window, now));
}

function expiredReport(window: LimitPoolMember["window"], now: number) {
  return window.resetsAt !== undefined && Date.parse(window.resetsAt) <= now;
}

function AccountStatus({
  limited,
  lastReported,
}: {
  readonly limited: boolean;
  readonly lastReported: boolean;
}) {
  const gt = useGT();
  if (lastReported && !limited)
    return <span className="text-xs text-muted-foreground">{gt`Last reported`}</span>;
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center rounded-full px-1.5 py-px text-2xs font-medium",
        limited ? "bg-warning/12 text-warning-foreground" : "bg-success/12 text-success-foreground",
      )}
    >
      {limited ? gt`Limited` : gt`Active`}
    </span>
  );
}

function SegmentPopover({
  account,
  window,
  reset,
  now,
  redeem,
  onRedeem,
  shown,
  onToggleShown,
}: {
  readonly account: LimitAccount;
  readonly window: LimitPoolMember["window"];
  readonly reset: LimitPoolWindow["resets"][number] | undefined;
  readonly now: number;
  readonly redeem: ReturnType<typeof useResetCredit> | null;
  readonly onRedeem: (choice: ResetCreditChoice) => void;
  readonly shown: boolean;
  readonly onToggleShown: () => void;
}) {
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const gt = useGT();
  const m = useMessages();
  const remaining = remainingPercent(window);
  const displayed = usageLimitDisplayPercent(remaining, showUsed);
  const timeLeft = paceRemainingPercent(window, now);
  const limited = accountIsLimited(account, now);
  const resetsIn = formatResetsIn(window, now, m, "in");
  const where = accountPlaces(account);
  const choices =
    redeem && account.redeem && account.limits.resetCredits?.availableCount
      ? resetCreditChoices(account.limits.resetCredits, account.redeem.input, now, true, m)
      : [];
  return (
    <div className="flex w-72 max-w-[calc(100vw-3rem)] flex-col gap-2.5 text-xs">
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="flex items-center gap-2 text-sm font-medium text-foreground">
          <AccountAvatar account={account} />
          <span className="min-w-0 truncate">
            {cleanAccountName(account) ?? providerLabelOf(account.driver)}
          </span>
          <AccountStatus limited={limited} lastReported={expiredReport(window, now)} />
        </span>
        {account.email ? (
          <RedactedSensitiveText
            value={account.email}
            ariaLabel={gt`Toggle account email visibility`}
            revealTooltip={gt`Click to reveal email`}
            hideTooltip={gt`Click to hide email`}
            className="w-fit"
          />
        ) : null}
      </div>
      <div className="flex flex-col gap-1 border-t border-border/60 pt-2.5">
        <Row label={gt`Checked`}>
          {formatFullTimestamp(account.limits.checkedAt, timestampFormat)}
        </Row>
        {account.plan ? (
          <Row label={gt({ context: "subscription plan" })`Plan`}>{account.plan}</Row>
        ) : null}
        {where ? (
          <Row
            label={
              account.environments.length > 0
                ? gt({ context: "machine hosting the provider" })`Host`
                : gt({ context: "signed in through a source" })`Via`
            }
          >
            {where}
          </Row>
        ) : null}
      </div>
      <div className="flex flex-col gap-1 border-t border-border/60 pt-2.5">
        <Row
          label={
            showUsed
              ? gt({ context: "consumed usage" })`Used`
              : gt({ context: "remaining usage" })`Left`
          }
        >
          {displayed}%
        </Row>
        {window.resetsAt && !expiredReport(window, now) ? (
          <Row label={gt({ context: "when the usage window resets" })`Resets`}>
            {formatUpcomingTimestamp(window.resetsAt, timestampFormat, now, undefined, m)}
            {resetsIn ? ` · ${resetsIn}` : ""}
          </Row>
        ) : null}
        {timeLeft !== null ? (
          <Row label={gt`Even pace`}>
            {showUsed
              ? gt`${{ elapsed: usageLimitDisplayPercent(timeLeft, true) }}% used by now`
              : gt`${{ timeLeft }}% left by now`}
          </Row>
        ) : null}
        {reset && reset.restoresPercent > 0 ? (
          <Row label={gt({ context: "a reset credit restores part of the pool" })`Restores`}>
            {gt`+${{ percent: reset.restoresPercent }}% of pool`}
          </Row>
        ) : null}
      </div>
      <div className="border-t border-border/60 pt-2.5">
        <Button size="xs" variant="outline" onClick={onToggleShown}>
          {shown ? gt`Hide this limit` : gt`Show this limit`}
        </Button>
      </div>
      {choices.length > 0 && redeem ? (
        <div className="flex flex-col gap-1.5 border-t border-border/60 pt-2.5 text-muted-foreground">
          {choices.map((choice) => (
            <span key={choice.key} className="flex items-center gap-3">
              <span className="tabular-nums">{choice.summary}</span>
              {choice.availableCount > 0 ? (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={redeem.busy || !redeem.canManageProviders}
                  className="ms-auto"
                  onClick={() => onRedeem(choice)}
                >
                  {redeem.busy ? gt`Using…` : choice.actionLabel}
                </Button>
              ) : null}
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Every segment on the page shares one popover, so hovering or clicking another
 * segment moves it instead of opening a second one. The payload is the segment
 * it currently describes.
 */
type SegmentPayload = Omit<Parameters<typeof SegmentPopover>[0], "now" | "onRedeem">;
const SegmentPopoverContext = createContext<ReturnType<
  typeof PopoverCreateHandle<SegmentPayload>
> | null>(null);

function ActiveSegmentPopover({
  handle,
  actions,
  payload,
  pools,
  now,
}: {
  readonly handle: ReturnType<typeof PopoverCreateHandle<SegmentPayload>>;
  readonly actions: RefObject<PopoverPrimitive.Root.Actions | null>;
  readonly payload: SegmentPayload;
  readonly pools: readonly LimitPool[];
  readonly now: number;
}) {
  const available = pools.some((pool) =>
    displayLimitWindows(pool).some((window) =>
      window.members.some(
        (member) =>
          member.account.key === payload.account.key &&
          member.window.id === payload.window.id &&
          member.window.kind === payload.window.kind &&
          Boolean(member.account.redeem) === Boolean(payload.redeem),
      ),
    ),
  );
  // The trigger is gone, so the popup has nothing to anchor to: an exit transition would
  // slide it to the viewport origin. Unmount it outright, which also clears Base UI's
  // active-trigger bookkeeping so the segment can open again when it comes back.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the popover handle and unmounts the Base UI popup before paint when its trigger is gone
  useLayoutEffect(() => {
    if (available) return;
    handle.close();
    actions.current?.unmount();
  }, [available, handle, actions]);
  return (
    <PopoverPopup side="top" sideOffset={6}>
      <SegmentPopover
        {...payload}
        now={now}
        onRedeem={(choice) => {
          handle.close();
          payload.redeem?.confirm(choice);
        }}
        onToggleShown={() => {
          handle.close();
          payload.onToggleShown();
        }}
      />
    </PopoverPopup>
  );
}

/**
 * The confirm is a sibling of the popover, not a child: dialogs stack under
 * popovers, and the popover closes as the confirm opens.
 */
function PoolSegment({
  account,
  ...props
}: {
  readonly account: LimitAccount;
  readonly window: LimitPoolMember["window"];
  readonly reset: LimitPoolWindow["resets"][number] | undefined;
  readonly color: string;
  readonly now: number;
  readonly label: string;
  readonly description?: string | undefined;
  readonly shown: boolean;
  readonly onToggleShown: () => void;
}) {
  return account.redeem ? (
    <RedeemableSegment account={account} redeemAt={account.redeem} {...props} />
  ) : (
    <SegmentTriggers account={account} redeem={null} {...props} />
  );
}

function RedeemableSegment({
  redeemAt,
  ...props
}: Omit<Parameters<typeof SegmentTriggers>[0], "redeem"> & {
  readonly redeemAt: NonNullable<LimitAccount["redeem"]>;
}) {
  const redeem = useResetCredit(redeemAt.environmentId);
  const gt = useGT();
  return (
    <>
      <SegmentTriggers redeem={redeem} {...props} />
      <ResetCreditDialog
        open={redeem.confirming}
        onOpenChange={redeem.setConfirming}
        choice={redeem.choice}
        onConfirm={() => void redeem.redeem()}
        disabled={!redeem.canManageProviders}
      />
      {/* The popover closed before the confirm, so progress and the outcome need a home outside it. */}
      {redeem.busy || redeem.status ? (
        <span role="status" className="col-span-full text-xs text-muted-foreground">
          <AccountName account={props.account} className="font-medium text-foreground" />{" "}
          {redeem.busy ? gt`Using reset credit…` : redeem.status}
        </span>
      ) : null}
    </>
  );
}

function SegmentTriggers({
  account,
  window,
  reset,
  redeem,
  color,
  now,
  label,
  description,
  shown,
  onToggleShown,
}: SegmentPayload & {
  readonly color: string;
  readonly now: number;
  readonly label: string;
  readonly description?: string | undefined;
}) {
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const popover = use(SegmentPopoverContext) ?? undefined;
  const payload: SegmentPayload = { account, window, reset, redeem, shown, onToggleShown };
  const remaining = remainingPercent(window);
  const displayed = usageLimitDisplayPercent(remaining, showUsed);
  const timeLeft = paceRemainingPercent(window, now);
  const [segmentRef, paceMark] = usePaceMark(
    timeLeft === null ? null : usageLimitDisplayPercent(timeLeft, showUsed),
  );
  const m = useMessages();
  const gt = useGT();
  const locale = useLocale();
  const native = window.credits;
  const format = (n: number) => n.toLocaleString(locale, { maximumFractionDigits: 3 });
  const amount =
    native?.remaining !== undefined
      ? native.total !== undefined
        ? gt`${{ remaining: format(native.remaining) }} of ${{ total: format(native.total) }} credits left`
        : gt`${{ remaining: format(native.remaining) }} credits left`
      : native?.used !== undefined
        ? gt`${{ used: format(native.used) }} credits used`
        : null;
  const resetsIn = expiredReport(window, now) ? gt`Last reported` : formatResetsIn(window, now, m);
  const credits = account.limits.resetCredits?.availableCount ?? 0;
  const name = cleanAccountName(account) ?? accountPlan(account) ?? providerLabelOf(account.driver);
  const segmentLabel = [
    amount,
    showUsed
      ? gt`${{ name }}: ${{ used: displayed }}% used`
      : gt`${{ name }}: ${{ remaining }}% left`,
    resetsIn,
    label,
    timeLeft === null ? null : gt`${{ timeLeft }}% of the window left`,
    credits
      ? gt`${plural(
          { count: credits },
          {
            one: part`${{ count: credits }} reset credit banked`,
            other: part`${{ count: credits }} reset credits banked`,
          },
        )}`
      : null,
  ]
    .filter(Boolean)
    .join(", ");
  const limited = usageWindowExhausted(account.driver, window, now);
  return (
    <PopoverTrigger
      handle={popover}
      payload={payload}
      openOnHover
      delay={450}
      render={
        <button
          type="button"
          aria-label={segmentLabel}
          className="flex w-full min-w-0 cursor-pointer flex-col justify-center gap-1.5 rounded-md px-2 py-2 text-start text-xs outline-none hover:bg-muted/65 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-[popup-open]:bg-muted/65"
        />
      }
    >
      <span className="flex w-full flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
        <span className="min-w-0 break-words text-muted-foreground">{label}</span>
        <span
          className={cn("text-sm font-semibold tabular-nums", limited && "text-warning-foreground")}
        >
          {showUsed ? gt`${{ used: displayed }}% used` : gt`${{ remaining }}% left`}
        </span>
      </span>
      <span
        ref={segmentRef}
        aria-hidden
        className="relative h-2.5 w-full rounded-full bg-muted"
        style={paceMark?.gappedTrack}
      >
        <span className="absolute inset-0 overflow-hidden rounded-full" style={paceMark?.gap}>
          <span
            className="absolute inset-y-0 left-0 rounded-full"
            style={{
              width: `${displayed}%`,
              backgroundColor: limited ? "var(--warning-foreground)" : color,
            }}
          />
        </span>
        {paceMark ? (
          <span
            className="absolute -inset-y-0.5 w-0.5 -translate-x-1/2 rounded-full bg-foreground"
            style={paceMark.tick}
          />
        ) : null}
      </span>
      {amount ? <span className="text-muted-foreground tabular-nums">{amount}</span> : null}
      {!resetsIn && !description ? null : (
        <span className="flex flex-wrap gap-x-1 text-muted-foreground tabular-nums">
          {resetsIn ? <span>{resetsIn}</span> : null}
          {description ? <span>{description}</span> : null}
        </span>
      )}
    </PopoverTrigger>
  );
}

function nextPoolRefill(pool: LimitPoolWindow, now: number) {
  return pool.resets.find((reset) => reset.at > now && reset.member.refillPercent > 0);
}

function PoolSummary({
  pool,
  now,
  label,
  description,
}: {
  readonly pool: LimitPoolWindow;
  readonly now: number;
  readonly label?: string | null | undefined;
  readonly description?: string | undefined;
}) {
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const m = useMessages();
  const nextRefill = nextPoolRefill(pool, now);
  const nextReset = pool.resets.find((reset) => reset.at > now);
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        {label !== null ? (
          <span className="text-sm font-medium text-foreground">{label ?? pool.label}</span>
        ) : null}
        <span className="flex items-baseline gap-2">
          <span className="text-sm font-semibold text-foreground tabular-nums">
            {usageLimitDisplayPercent(pool.remainingPercent, showUsed)}%
          </span>
          <span className="inline-flex items-center gap-2 text-sm text-muted-foreground">
            <span>
              {showUsed ? (
                <T context="consumed usage percentage">used</T>
              ) : (
                <T context="remaining usage percentage">left</T>
              )}
            </span>
            {pool.pace ? <PaceIcon pace={pool.pace} /> : null}
          </span>
        </span>
        {nextReset && nextReset.at !== nextRefill?.at ? (
          <span className="text-xs text-muted-foreground tabular-nums">
            <T context="when the usage window resets">
              Resets in <Var>{formatDuration(nextReset.at - now, m)}</Var>
            </T>
          </span>
        ) : null}
        {nextRefill && pool.columns.length > 1 ? (
          <span className="text-xs text-muted-foreground tabular-nums">
            <T context="usage limit refill">
              <span className="font-medium text-foreground">
                ↻ +<Var>{Math.round(nextRefill.member.refillPercent)}</Var>%
              </span>{" "}
              for{" "}
              <Var>
                <AccountName
                  account={nextRefill.member.account}
                  className="inline-flex min-w-0 items-center font-medium text-foreground"
                />
              </Var>{" "}
              in <Var>{formatDuration(nextRefill.at - now, m)}</Var>
            </T>
          </span>
        ) : null}
      </div>
      {description ? <p className="text-xs text-muted-foreground">{description}</p> : null}
    </div>
  );
}

type ExternalUsageLink = ReturnType<typeof collectExternalUsageLinks>[number];

function ExternalUsageMessage({ link }: { readonly link: ExternalUsageLink }) {
  return link.url === CHATGPT_USAGE_URL ? (
    <T>
      Tess cannot show limits for ChatGPT connections. View your usage in ChatGPT, or use a Codex
      CLI subscription login to see limits here.
    </T>
  ) : (
    (link.message ?? null)
  );
}

function ManageUsageButton({ link }: { readonly link: ExternalUsageLink }) {
  const gt = useGT();
  return (
    <Button
      variant="ghost-muted"
      size="xs"
      onClick={() => void ensureLocalApi().shell.openExternal(link.url)}
    >
      {gt`Manage usage`}
      <ExternalLinkIcon className="size-3.5" aria-hidden="true" />
    </Button>
  );
}

/** A provider that already has limit bars keeps its external usage note behind an info button. */
function ExternalUsageInfo({ link }: { readonly link: ExternalUsageLink }) {
  return (
    <Popover>
      <PopoverTrigger
        openOnHover
        render={<Button size="icon-micro" variant="ghost-muted" aria-label={link.label} />}
      >
        <InfoIcon className="size-3.5" />
      </PopoverTrigger>
      <PopoverPopup
        side="bottom"
        align="start"
        width="md"
        padding="compact"
        aria-label={link.label}
      >
        <div className="flex flex-col items-start gap-1.5 text-xs">
          <p className="text-foreground">
            <ExternalUsageMessage link={link} />
          </p>
          <p className="break-words text-muted-foreground">{link.accounts.join(", ")}</p>
          <span className="-ms-2">
            <ManageUsageButton link={link} />
          </span>
        </div>
      </PopoverPopup>
    </Popover>
  );
}

function PoolSection({
  pool,
  now,
  links,
}: {
  readonly pool: LimitPool;
  readonly now: number;
  readonly links: readonly ExternalUsageLink[];
}) {
  const color = barColor(pool.driver);
  const label = providerClients.get(pool.driver)?.label ?? String(pool.driver);
  const gt = useGT();
  const m = useMessages();
  const visibility = usePrimarySettings((settings) => settings.usageLimitWindowVisibility);
  const updateSettings = useUpdatePrimarySettings();
  const limitedCount = pool.accounts.filter((account) => accountIsLimited(account, now)).length;

  const windows = displayLimitWindows(pool).map((window) => {
    const details =
      pool.driver === "cursor" ? cursorUsageWindowDetails(window.id, pool, m) : undefined;
    return {
      window,
      details,
      key: `${window.kind}:${window.id}`,
      members: new Map(window.members.map((member) => [member.account.key, member])),
      resets: new Map(window.resets.map((reset) => [reset.member.account.key, reset])),
    };
  });
  const shownKeys = shownUsageLimitWindowKeys(
    pool.driver,
    windows.map(({ window }) => window),
    visibility,
  );
  const setShown = (window: LimitPoolWindow, shown: boolean) => {
    updateSettings({
      usageLimitWindowVisibility: setUsageLimitWindowShown(visibility, pool.driver, window, shown),
    });
  };
  const ordered = [...pool.accounts].sort(
    (a, b) => Number(accountIsLimited(b, now)) - Number(accountIsLimited(a, now)),
  );
  const count = ordered.length;
  const titleOrdinals = new Map<string, number>();
  const seenTitles = new Map<string, number>();
  // Same-plan accounts need an ordinal once machines leave the title; key order keeps it stable when one hits its limit.
  for (const account of pool.accounts.toSorted((a, b) => a.key.localeCompare(b.key))) {
    const title = cleanAccountName(account) ?? accountPlan(account) ?? "";
    const seen = (seenTitles.get(title) ?? 0) + 1;
    seenTitles.set(title, seen);
    if (seen > 1) titleOrdinals.set(account.key, seen);
  }
  const summaries = count > 1 && (
    <CollapsiblePanel animate={false}>
      <div className="space-y-2 rounded-lg bg-muted/40 px-3 py-2.5">
        {windows
          .filter(({ key }) => shownKeys.has(key))
          .map(({ window, key, details }) => (
            <PoolSummary
              key={key}
              pool={window}
              now={now}
              label={details?.label}
              description={details?.description}
            />
          ))}
      </div>
    </CollapsiblePanel>
  );
  return (
    <section id={`usage-${pool.driver}`} className="@container/limits min-w-0 scroll-mt-4">
      <Collapsible>
        <div className="flex min-h-8 flex-wrap items-center gap-x-3 gap-y-1 pb-1.5">
          <h2 className="flex items-center gap-2 text-sm font-semibold">
            <ProviderInstanceIcon
              driverKind={pool.driver}
              displayName={label}
              indicatorBackground="var(--background)"
              className="size-5"
              iconClassName="size-4 text-foreground/80"
            />
            {label}
          </h2>
          {links.map((link) => (
            <ExternalUsageInfo key={`${link.driver}:${link.url}`} link={link} />
          ))}
          {count > 1 ? (
            <>
              <span className="text-xs text-muted-foreground">
                {gt`${plural({ count }, { one: part`${{ count }} account`, other: part`${{ count }} accounts` })}`}
              </span>
              {limitedCount > 0 ? (
                <span className="text-xs text-warning-foreground">
                  {gt`${{ count: limitedCount }} limited`}
                </span>
              ) : null}
              <CollapsibleTrigger className="group ms-auto flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-1 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
                <T>Pooled</T>
                <ChevronRightIcon
                  aria-hidden
                  className="size-3.5 group-data-panel-open:rotate-90"
                />
              </CollapsibleTrigger>
            </>
          ) : null}
        </div>
        {summaries}
      </Collapsible>
      <div className="divide-y divide-border/55 border-t">
        {ordered.map((account) => {
          const credits = account.limits.resetCredits?.availableCount ?? 0;
          const allowances = windows.flatMap(({ window, key, details, members, resets }) => {
            const member = members.get(account.key);
            if (!member) return [];
            // A weekly block reduces pooled capacity without spending the account's session quota.
            const reported =
              account.limits.windows.find(
                (w) => w.kind === member.window.kind && w.id === member.window.id,
              ) ?? member.window;
            return [{ window, key, details, reported, reset: resets.get(account.key) }];
          });
          // The pool already orders windows by kind, so the first limit stays the plan allowance.
          const cellFor = (
            { window, key, details, reported, reset }: (typeof allowances)[number],
            shown: boolean,
          ) => (
            <PoolSegment
              key={key}
              account={account}
              window={reported}
              color={normalizeProviderAccentColor(account.accentColor) ?? color}
              reset={reset}
              label={details?.label ?? window.label}
              description={details?.description}
              now={now}
              shown={shown}
              onToggleShown={() => setShown(window, !shown)}
            />
          );
          const shownCells = allowances
            .filter((allowance) => shownKeys.has(allowance.key))
            .map((allowance) => cellFor(allowance, true));
          const hiddenCells = allowances
            .filter((allowance) => !shownKeys.has(allowance.key))
            .map((allowance) => cellFor(allowance, false));
          const name = cleanAccountName(account);
          const plan = accountPlan(account);
          const title = name ?? plan;
          const ordinal = titleOrdinals.get(account.key);
          const showPlan = name && plan && !name.toLowerCase().includes(plan.toLowerCase());
          const details = showPlan ? plan : null;
          const accent = normalizeProviderAccentColor(account.accentColor);
          return (
            <div
              key={account.key}
              className="grid min-w-0 items-center gap-x-6 py-1 @min-[34rem]/limits:grid-cols-[minmax(0,1fr)_2fr]"
            >
              <div className="min-w-0 py-1.5 ps-0.5">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm font-medium">
                  {accent ? (
                    <span
                      aria-hidden
                      className="size-2 shrink-0 rounded-full"
                      style={{ backgroundColor: accent }}
                    />
                  ) : null}
                  {title ? (
                    <span className="min-w-0 wrap-anywhere">
                      {ordinal ? `${title} · ${ordinal}` : title}
                    </span>
                  ) : (
                    <span className="min-w-0 wrap-anywhere">
                      {ordinal ? (
                        <>
                          <AccountName account={account} />
                          {` · ${ordinal}`}
                        </>
                      ) : (
                        <AccountName account={account} />
                      )}
                    </span>
                  )}
                  {accountIsLimited(account, now) ? (
                    <span className="text-xs text-warning-foreground">
                      <T>Limited</T>
                    </span>
                  ) : null}
                  {credits > 0 ? (
                    <span className="flex items-center gap-1 text-xs text-muted-foreground">
                      <TicketIcon className="size-3" aria-hidden />
                      {credits}
                    </span>
                  ) : null}
                  <AccountSettingsLink account={account} />
                </div>
                {details ? (
                  <p className="mt-0.5 text-xs wrap-anywhere text-muted-foreground">{details}</p>
                ) : null}
              </div>
              <div className="min-w-0">
                {shownCells}
                {account.limits.zeroSpendCap &&
                !allowances.some(({ window }) => window.kind === "monthly") ? (
                  <span className="block px-2 text-xs text-muted-foreground">{gt`$0 cap`}</span>
                ) : null}
                {hiddenCells.length > 0 ? (
                  <Collapsible>
                    <CollapsibleTrigger className="group flex cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-xs text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
                      <ChevronRightIcon
                        className="size-3.5 group-data-panel-open:rotate-90"
                        aria-hidden
                      />
                      <span className="group-data-panel-open:hidden">
                        {gt`Show all limits (${{ count: hiddenCells.length }})`}
                      </span>
                      <span className="hidden group-data-panel-open:inline">{gt`Show less`}</span>
                    </CollapsibleTrigger>
                    <CollapsiblePanel animate={false}>{hiddenCells}</CollapsiblePanel>
                  </Collapsible>
                ) : null}
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}

export function UsageLimitsPooled({
  presentations,
  now,
  onRequestSync,
  onRequestRetry,
  queuedByEnvironment,
}: {
  readonly presentations: Parameters<typeof collectLimitAccounts>[0];
  readonly now: number;
  /** Brings one account's sign-in to its own machine. */
  readonly onRequestSync?: ((entry: LimitNoticeEntry) => void | Promise<unknown>) | undefined;
  /** Checks one account on its own machine again after it failed to run. */
  readonly onRequestRetry?: ((entry: LimitNoticeEntry) => void | Promise<unknown>) | undefined;
  /** Runs the load guard is holding, per machine. Only machines holding runs appear. */
  readonly queuedByEnvironment?:
    | ReadonlyMap<string, { readonly label: string; readonly count: number }>
    | undefined;
}) {
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const gt = useGT();
  const m = useMessages();
  const [segmentPopover] = useState(() => PopoverCreateHandle<SegmentPayload>());
  const segmentPopoverActions = useRef<PopoverPrimitive.Root.Actions | null>(null);
  const pools = collectLimitPools(collectLimitAccounts(presentations), now);
  const quotaSources = collectHttpQuotaSources(presentations);
  const noticeEntries = collectLimitNoticeEntries(presentations, m);
  const manageable = useEnvironmentsWithScope(
    [...presentations.keys()].map((environmentId) => ({ environmentId })),
    AuthProvidersManageScope,
  );
  const usageAccessKeys = actionableUsageAccessKeys(presentations, manageable);
  const canAllowUsageAccess = (entry: LimitNoticeEntry) =>
    usageAccessKeys.has(`${entry.environmentId}\u0000${entry.instanceId ?? ""}`);
  const hasUrgentNotices = groupLimitNotices(noticeEntries, canAllowUsageAccess).urgent.length > 0;
  const externalLinks = collectExternalUsageLinks(presentations, m);
  const unplacedLinks = externalLinks.filter(
    (link) => !pools.some((pool) => pool.driver === link.driver),
  );
  return (
    <div className="flex flex-col gap-6">
      {pools.length === 0 &&
      externalLinks.length === 0 &&
      quotaSources.length === 0 &&
      !hasUrgentNotices ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-sm text-muted-foreground">
            <T>No provider on the selected environments reports subscription limits.</T>
          </p>
          <Button variant="outline" size="xs" render={<Link to="/settings/providers" />}>
            <T>Provider settings</T>
          </Button>
        </div>
      ) : null}
      <SegmentPopoverContext value={segmentPopover}>
        {pools.map((pool) => (
          <PoolSection
            key={pool.driver}
            pool={pool}
            now={now}
            links={externalLinks.filter((link) => link.driver === pool.driver)}
          />
        ))}
      </SegmentPopoverContext>
      <Popover handle={segmentPopover} actionsRef={segmentPopoverActions}>
        {({ payload }) =>
          payload ? (
            <ActiveSegmentPopover
              handle={segmentPopover}
              actions={segmentPopoverActions}
              payload={payload}
              pools={pools}
              now={now}
            />
          ) : null
        }
      </Popover>
      {quotaSources.map((source) => (
        <section key={source.key} className="space-y-3 rounded-xl border p-4">
          <h2 className="text-sm font-medium">{source.label}</h2>
          {source.quotaAccounts?.map((account) => (
            <div key={account.id} className="space-y-1">
              <h3 className="text-sm font-medium">{account.label}</h3>
              {account.windows.map((window) => {
                const remaining = remainingPercent(window);
                const reset = formatResetsIn(window, now, m);
                return (
                  <div
                    key={window.id}
                    className="flex justify-between gap-3 text-sm text-muted-foreground"
                  >
                    <span>{window.label}</span>
                    <span>
                      {showUsed
                        ? gt`${{ used: usageLimitDisplayPercent(remaining, true) }}% used`
                        : gt`${{ remaining }}% left`}
                      {reset ? ` · ${reset}` : ""}
                    </span>
                  </div>
                );
              })}
            </div>
          ))}
        </section>
      ))}
      {unplacedLinks.map((link) => (
        <section
          key={`${link.driver}:${link.url}`}
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border p-4"
        >
          <div className="flex min-w-0 flex-1 items-center gap-3">
            {link.url === CHATGPT_USAGE_URL ? (
              <OpenAI className="size-5 shrink-0" aria-hidden="true" />
            ) : null}
            <div className="min-w-0 space-y-1">
              <h2 className="text-sm font-medium">{link.label}</h2>
              <p className="text-xs break-words text-muted-foreground">
                {link.accounts.join(", ")}
              </p>
              <p className="max-w-xl text-xs text-muted-foreground empty:hidden">
                <ExternalUsageMessage link={link} />
              </p>
            </div>
          </div>
          <ManageUsageButton link={link} />
        </section>
      ))}
      <QueuedLines queuedByEnvironment={queuedByEnvironment} />
      <LimitNotices
        entries={noticeEntries}
        hasAllowances={pools.length > 0 || quotaSources.some((s) => s.quotaAccounts?.length)}
        onRequestSync={onRequestSync}
        onRequestRetry={onRequestRetry}
        needsUsageAccess={canAllowUsageAccess}
      />
    </div>
  );
}

function QueuedLines({
  queuedByEnvironment,
}: {
  readonly queuedByEnvironment:
    | ReadonlyMap<string, { readonly label: string; readonly count: number }>
    | undefined;
}) {
  const gt = useGT();
  const lines = [...(queuedByEnvironment ?? [])].filter(([, queued]) => queued.count > 0);
  if (lines.length === 0) return null;
  return (
    <div className="flex flex-col gap-1 text-xs text-muted-foreground">
      {lines.map(([environmentId, queued]) => (
        <span key={environmentId} className="tabular-nums">
          {gt`${{ label: queued.label }} · ${plural({ count: queued.count }, { one: part`${{ count: queued.count }} run queued`, other: part`${{ count: queued.count }} runs queued` })}`}
        </span>
      ))}
    </div>
  );
}
