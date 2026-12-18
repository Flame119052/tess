import {
  peerLinkProviderLoginSync,
  type EnvironmentId,
  type ProviderSyncDeliveryItem,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useState, type ReactNode } from "react";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import type { EnrollmentHostLinks, SignInRoute } from "./homeEnrollment.logic";

import {
  deliveryExplanation,
  deliveryGroups,
  deliveryNeedsAction,
  deliveryProviderName,
} from "./providerDelivery";

function describeDelivery(gt: ReturnType<typeof useGT>, item: ProviderSyncDeliveryItem) {
  return `${deliveryProviderName(item)} · ${deliveryExplanation(gt, item)}`;
}

type SharingResult = {
  readonly providersSynced?: number;
  readonly providersDeclined?: number;
  readonly providersPending?: number;
  readonly noShareableAccounts?: boolean;
  readonly providers?: ReadonlyArray<ProviderSyncDeliveryItem>;
};

/** Whether a sharing receipt needs the user; per-provider items decide when the host sends them. */
export function sharingNeedsAttention(result: SharingResult) {
  const providers = result.providers ?? [];
  if (providers.length > 0) {
    return providers.some(deliveryNeedsAction) || hasUnlistedIssues(result);
  }
  return (
    !result.providersSynced ||
    (result.providersDeclined ?? 0) > 0 ||
    (result.providersPending ?? 0) > 0
  );
}

// Older senders can report a count without an instance id for every provider.
export function hasUnlistedIssues(result: SharingResult) {
  const itemized = (outcome: ProviderSyncDeliveryItem["outcome"]) =>
    (result.providers ?? []).filter((item) => item.outcome === outcome).length;
  return (
    (result.providersDeclined ?? 0) > itemized("declined") ||
    (result.providersPending ?? 0) > itemized("pending")
  );
}

export function sharingReceipt(
  gt: ReturnType<typeof useGT>,
  target: string,
  result: SharingResult,
) {
  const providers = result.providers ?? [];
  if (providers.length > 0) {
    const groups = deliveryGroups(providers);
    const synced = groups.synced.map(deliveryProviderName);
    const installing = groups.installing.map(deliveryProviderName);
    const issues = groups.issues.map((item) => describeDelivery(gt, item));
    const skipped = groups.skipped.map((item) => describeDelivery(gt, item));
    const parts = [
      synced.length > 0 ? gt`Synced on ${{ target }}: ${{ providers: synced.join(", ") }}.` : "",
      installing.length > 0
        ? gt`Installing on ${{ target }}: ${{ providers: installing.join(", ") }}.`
        : "",
      issues.length > 0 ? gt`Needs attention: ${{ providers: issues.join(" · ") }}.` : "",
      skipped.length > 0 ? gt`Skipped: ${{ providers: skipped.join(" · ") }}.` : "",
    ];
    return parts.filter((part) => part.length > 0).join(" ");
  }
  if (result.noShareableAccounts)
    return gt`No accounts to share. On your machine, enable the provider, sign in and turn on Share this account.`;
  if ((result.providersPending ?? 0) > 0)
    return result.providersSynced
      ? gt`Some sign-ins reached ${{ target }}. Check Providers there and retry the rest.`
      : gt`${{ target }} couldn’t save the sign-ins. Check Providers there and retry.`;
  if ((result.providersDeclined ?? 0) > 0) {
    return result.providersSynced
      ? gt`Some sign-ins synced on ${{ target }}. Check Providers for the rest.`
      : gt`${{ target }} declined the sign-ins. Check Providers on that machine.`;
  }
  if (result.providersSynced === 0)
    return gt`Sharing is on for ${{ target }}. No sign-ins confirmed. Check Providers on your machine.`;
  return result.providersSynced
    ? gt`Sign-ins synced on ${{ target }}`
    : gt`Sharing is on for ${{ target }}. No sign-ins confirmed yet.`;
}

/** How the home-wide choice reaches one target: a worker it covers, another home, or neither. */
export type RouteCoverage = "worker" | "joining" | "home" | "outside" | null;

function routeStatus(route: SignInRoute, gt: ReturnType<typeof useGT>, coverage: RouteCoverage) {
  if (route.link.relinkRequired || route.link.status === "expired")
    return gt`Reconnect to resume sharing`;
  if (route.link.status === "unreachable") return gt`Not answering right now.`;
  switch (route.blocked) {
    case "full-access-required":
      return gt`Full access required`;
    case "update-required":
      return gt`Update Tess on the sending machine`;
    case "no-permission":
      return gt`Limited permissions`;
    case "source-restricted":
      return gt`This machine doesn’t accept sign-ins from here. Change its source in Provider sign-ins.`;
    case "destination-unavailable":
      return gt`Connect this machine and check its list of your machines`;
    case "source-unavailable":
    case "unknown-host":
      return gt`Check the sending machine’s list of your machines`;
    case "link-changed":
    case "link-unavailable":
      return gt`Check this connection`;
    case null: {
      if (route.enabled !== peerLinkProviderLoginSync(route.link))
        return route.enabled ? gt`Starts when you save` : gt`Stops when you save`;
      switch (coverage) {
        case "worker":
          return route.enabled
            ? gt`Sharing on · every remote server and this link`
            : gt`Sharing on · every remote server`;
        case "joining":
          return route.enabled
            ? gt`Sharing on · this link, and every remote server once it has your machine list`
            : gt`Sharing on · every remote server, once it has your machine list`;
        case "home":
          return route.enabled
            ? gt`Sharing on · this link only`
            : gt`Sharing off · your machines keep their own sign-ins`;
        case "outside":
          return route.enabled
            ? gt`Sharing on · this link only`
            : gt`Sharing off · not one of this machine’s remote servers`;
        case null:
          return route.enabled ? gt`Sharing on` : gt`Sharing off`;
      }
      return null;
    }
  }
}

export function ProviderSignInRoutes({
  hosts,
  routes,
  disabled,
  chooseHomes,
  change,
  renderLink,
  renderRecovery,
  refresh,
  coverage,
}: {
  readonly hosts: ReadonlyArray<EnrollmentHostLinks>;
  readonly routes: ReadonlyArray<SignInRoute>;
  readonly disabled: boolean;
  readonly chooseHomes: () => void;
  readonly change: (route: SignInRoute, enabled: boolean) => void;
  readonly renderLink: (hostId: EnvironmentId) => ReactNode;
  readonly renderRecovery: (route: SignInRoute) => ReactNode;
  readonly refresh: (hostId: EnvironmentId) => void;
  /** Set while the chosen homes send to every worker: who that choice reaches. */
  readonly coverage?: (route: SignInRoute) => RouteCoverage;
}) {
  const gt = useGT();
  const [selected, setSelected] = useState<EnvironmentId | null>(null);
  const source = hosts.find((host) => host.hostId === selected) ?? hosts[0];
  if (!source)
    return (
      <div className="flex flex-col items-start gap-3 py-3">
        <p className="text-sm">
          <T>Choose a machine to share sign-ins from.</T>
        </p>
        <Button size="sm" variant="outline" disabled={disabled} onClick={chooseHomes}>
          <T>Choose your machines…</T>
        </Button>
      </div>
    );
  const rows = routes.filter((route) => route.hostId === source.hostId);
  const waiting = source.state === "loading" || source.state === "refreshing";
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="text-muted-foreground">
          <T>Send from</T>
        </span>
        {hosts.length === 1 ? (
          <strong className="min-w-0 truncate font-medium">{source.hostLabel}</strong>
        ) : (
          <Select
            value={source.hostId}
            onValueChange={(value) => {
              if (value !== null) setSelected(value);
            }}
          >
            <SelectTrigger size="sm" className="w-auto max-w-64" aria-label={gt`Send from`}>
              <SelectValue>
                {(value: EnvironmentId) => hosts.find((host) => host.hostId === value)?.hostLabel}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup alignItemWithTrigger={false}>
              {hosts.map((host) => (
                <SelectItem key={host.hostId} value={host.hostId}>
                  {host.hostLabel}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        )}
        <div className="ml-auto flex items-center gap-1">
          <Button
            size="xs"
            variant="ghost-muted"
            disabled={disabled || waiting}
            onClick={() => refresh(source.hostId)}
          >{gt`Refresh`}</Button>
          {source.state === "loaded" ? renderLink(source.hostId) : null}
        </div>
      </div>
      {waiting ? (
        <p
          role="status"
          className="text-sm text-muted-foreground"
        >{gt`Reading links from ${{ label: source.hostLabel }}…`}</p>
      ) : source.state === "error" ? (
        <p
          role="alert"
          className="text-sm text-muted-foreground"
        >{gt`Couldn’t read links from ${{ label: source.hostLabel }}. Check its connection, then refresh.`}</p>
      ) : rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          <T>Link a machine from here to share sign-ins with it.</T>
        </p>
      ) : (
        <ul className="divide-y divide-border/60 border-y border-border/60">
          {rows.map((route) => {
            const reconnect = route.link.relinkRequired || route.link.status === "expired";
            return (
              <li key={route.targetId} className="flex items-center gap-3 py-2.5">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium">{route.targetLabel}</p>
                  <p className="text-xs text-muted-foreground">
                    {routeStatus(route, gt, coverage?.(route) ?? null)}
                  </p>
                </div>
                {reconnect || route.blocked === "destination-unavailable"
                  ? renderRecovery(route)
                  : null}
                {route.blocked === "full-access-required" ||
                (reconnect && !peerLinkProviderLoginSync(route.link)) ? null : (
                  <Switch
                    aria-label={gt`Send provider sign-ins from ${{ host: route.hostLabel }} to ${{ target: route.targetLabel }}`}
                    checked={route.enabled}
                    disabled={
                      disabled ||
                      !source.canSetLoginSync ||
                      (route.blocked !== null && !route.enabled)
                    }
                    onCheckedChange={(enabled) => change(route, enabled)}
                  />
                )}
              </li>
            );
          })}
        </ul>
      )}
      <p className="text-xs text-muted-foreground">
        <T>
          Only full-access links can receive sign-ins. Turning sharing off stops future copies. It
          leaves existing sign-ins in place.
        </T>
      </p>
    </div>
  );
}
