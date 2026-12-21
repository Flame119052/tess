import type { EnvironmentId, ProviderSyncDeliveryItem } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { CheckIcon, ChevronRightIcon, CircleAlertIcon } from "lucide-react";
import type { ReactNode } from "react";

import { useEnvironment, useEnvironmentProviders } from "~/state/environments";
import {
  deliveryDestinationState,
  deliveryExplanation,
  deliveryProviderName,
  destinationInstanceLink,
  groupDeliveryLive,
  type DeliveryDestinationSnapshot,
} from "./providerDelivery";

export function ProviderDeliveryDetails({
  environmentId,
  providers,
  destination,
}: {
  readonly environmentId: EnvironmentId;
  readonly providers: readonly ProviderSyncDeliveryItem[];
  /** Live destination snapshot; read from environment state when omitted, for tests. */
  readonly destination?: DeliveryDestinationSnapshot | null;
}) {
  const gt = useGT();
  const environment = useEnvironment(environmentId);
  const providersByEnvironment = useEnvironmentProviders();
  const instances = environment?.serverConfig?.settings.providerInstances;
  const live: DeliveryDestinationSnapshot | null =
    destination !== undefined
      ? destination
      : {
          connected: environment?.connection.phase === "connected",
          providers: providersByEnvironment.get(environmentId),
          instances,
        };
  const stateOf = (item: ProviderSyncDeliveryItem) => deliveryDestinationState(item, live);
  const { verified, syncedEarlier, installing, issues, skipped } = groupDeliveryLive(
    providers,
    stateOf,
  );
  const label = (item: ProviderSyncDeliveryItem) => {
    const instance =
      destination !== undefined
        ? live?.instances?.[String(item.instanceId)]
        : instances?.[item.instanceId];
    return (instance?.driver === item.driver && instance.displayName) || deliveryProviderName(item);
  };
  const linkSearch = (item: ProviderSyncDeliveryItem) => {
    const instanceId = destinationInstanceLink(item, stateOf(item));
    return instanceId === null ? { environmentId } : { environmentId, instanceId };
  };
  const linkedNames = (items: readonly ProviderSyncDeliveryItem[]): ReactNode =>
    items.map((item, index) => (
      <span key={item.instanceId}>
        {index > 0 ? ", " : null}
        <Link
          to="/settings/providers"
          search={linkSearch(item)}
          className="underline-offset-2 hover:underline focus-visible:outline focus-visible:outline-ring"
        >
          {label(item)}
        </Link>
      </span>
    ));
  return (
    <div className="min-w-0 space-y-1.5 text-xs leading-5 text-muted-foreground [overflow-wrap:anywhere]">
      {verified.length > 0 ? (
        <p className="flex items-start gap-1.5">
          <CheckIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-success" />
          <span>
            {gt`Signed in there now`} · {linkedNames(verified)}
          </span>
        </p>
      ) : null}
      {syncedEarlier.length > 0 ? (
        <p>
          {gt`Synced earlier`} · {linkedNames(syncedEarlier)}
        </p>
      ) : null}
      {installing.length > 0 ? (
        <p>
          {gt`Installing`} · {linkedNames(installing)}
        </p>
      ) : null}
      {issues.length > 0 ? (
        <div className="divide-y divide-border/60 rounded-lg border border-border/70">
          {issues.map((item) => (
            <Link
              key={item.instanceId}
              to="/settings/providers"
              search={linkSearch(item)}
              className="flex items-center gap-2 rounded-md px-2.5 py-2 hover:bg-muted focus-visible:outline focus-visible:outline-ring"
            >
              <CircleAlertIcon aria-hidden className="size-3.5 shrink-0 text-warning" />
              <span className="min-w-0 flex-1">
                <span className="font-medium text-foreground">{label(item)}</span>
                {" · "}
                {deliveryExplanation(gt, item)}
              </span>
              <ChevronRightIcon aria-hidden className="size-3.5 shrink-0 rtl:rotate-180" />
            </Link>
          ))}
        </div>
      ) : null}
      {skipped.length > 0 ? (
        <details>
          <summary className="w-fit cursor-pointer hover:text-foreground">{gt`Skipped (${{ count: skipped.length }})`}</summary>
          {skipped.map((item) => (
            <p className="ps-4" key={item.instanceId}>
              {linkedNames([item])} · {deliveryExplanation(gt, item)}
            </p>
          ))}
        </details>
      ) : null}
    </div>
  );
}
