import { peerLinkProviderLoginSync, type EnvironmentId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useState, type ReactNode } from "react";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import type { EnrollmentHostLinks, SignInRoute } from "./homeEnrollment.logic";

export function sharingReceipt(
  gt: ReturnType<typeof useGT>,
  target: string,
  result: {
    readonly providersSynced?: number;
    readonly providersDeclined?: number;
    readonly providersPending?: number;
    readonly noShareableAccounts?: boolean;
  },
) {
  if (result.noShareableAccounts)
    return gt`No accounts to share. On the home machine, enable the provider, sign in and turn on Share this account.`;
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
    return gt`Sharing is on for ${{ target }}. No sign-ins confirmed. Check Providers on the home machine.`;
  return result.providersSynced
    ? gt`Sign-ins synced on ${{ target }}`
    : gt`Sharing is on for ${{ target }}. No sign-ins confirmed yet.`;
}

function routeStatus(route: SignInRoute, gt: ReturnType<typeof useGT>) {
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
      return gt`This machine doesn’t accept this home. Change its source in Provider sign-ins.`;
    case "destination-unavailable":
      return gt`Connect this machine and check its home list`;
    case "source-unavailable":
    case "unknown-host":
      return gt`Check the sending machine’s home list`;
    case "link-changed":
    case "link-unavailable":
      return gt`Check this connection`;
    case null: {
      if (route.enabled !== peerLinkProviderLoginSync(route.link))
        return route.enabled ? gt`Starts when you save` : gt`Stops when you save`;
      return route.enabled ? gt`Sharing on` : gt`Sharing off`;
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
}: {
  readonly hosts: ReadonlyArray<EnrollmentHostLinks>;
  readonly routes: ReadonlyArray<SignInRoute>;
  readonly disabled: boolean;
  readonly chooseHomes: () => void;
  readonly change: (route: SignInRoute, enabled: boolean) => void;
  readonly renderLink: (hostId: EnvironmentId) => ReactNode;
  readonly renderRecovery: (route: SignInRoute) => ReactNode;
  readonly refresh: (hostId: EnvironmentId) => void;
}) {
  const gt = useGT();
  const [selected, setSelected] = useState<EnvironmentId | null>(null);
  const source = hosts.find((host) => host.hostId === selected) ?? hosts[0];
  if (!source)
    return (
      <div className="flex flex-col items-start gap-3 py-3">
        <p className="text-sm">
          <T>Choose a home machine to send sign-ins from.</T>
        </p>
        <Button size="sm" variant="outline" disabled={disabled} onClick={chooseHomes}>
          <T>Choose home machines…</T>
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
          <T>Link a machine from this home to share sign-ins with it.</T>
        </p>
      ) : (
        <ul className="divide-y divide-border/60 border-y border-border/60">
          {rows.map((route) => {
            const reconnect = route.link.relinkRequired || route.link.status === "expired";
            return (
              <li key={route.targetId} className="flex items-center gap-3 py-2.5">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium">{route.targetLabel}</p>
                  <p className="text-xs text-muted-foreground">{routeStatus(route, gt)}</p>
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
