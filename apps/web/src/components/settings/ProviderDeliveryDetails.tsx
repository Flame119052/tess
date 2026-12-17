import type { EnvironmentId, ProviderSyncDeliveryItem } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { CheckIcon, ChevronRightIcon, CircleAlertIcon } from "lucide-react";

import { useEnvironment } from "~/state/environments";
import { deliveryExplanation, deliveryGroups, deliveryProviderName } from "./providerDelivery";

export function ProviderDeliveryDetails({
  environmentId,
  providers,
}: {
  readonly environmentId: EnvironmentId;
  readonly providers: readonly ProviderSyncDeliveryItem[];
}) {
  const gt = useGT();
  const instances = useEnvironment(environmentId)?.serverConfig?.settings.providerInstances;
  const { synced, installing, issues, skipped } = deliveryGroups(providers);
  const label = (item: ProviderSyncDeliveryItem) => {
    const instance = instances?.[item.instanceId];
    return (instance?.driver === item.driver && instance.displayName) || deliveryProviderName(item);
  };
  return (
    <div className="min-w-0 space-y-1.5 text-xs leading-5 text-muted-foreground [overflow-wrap:anywhere]">
      {synced.length > 0 ? (
        <p className="flex items-start gap-1.5">
          <CheckIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-success" />
          <span>
            {gt`Synced`} · {synced.map(label).join(", ")}
          </span>
        </p>
      ) : null}
      {installing.length > 0 ? (
        <p>
          {gt`Installing`} · {installing.map(label).join(", ")}
        </p>
      ) : null}
      {issues.length > 0 ? (
        <div className="divide-y divide-border/60 rounded-lg border border-border/70">
          {issues.map((item) => (
            <Link
              key={item.instanceId}
              to="/settings/providers"
              search={{ environmentId, instanceId: item.instanceId }}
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
              {label(item)} · {deliveryExplanation(gt, item)}
            </p>
          ))}
        </details>
      ) : null}
    </div>
  );
}
