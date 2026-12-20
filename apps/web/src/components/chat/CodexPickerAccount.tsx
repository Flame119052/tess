import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ServerProvider } from "@t3tools/contracts";
import { instanceHubs } from "@t3tools/shared/usageLimits";
import { T, useGT } from "gt-react";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { serverEnvironment } from "../../state/server";
import { RedactedSensitiveText } from "../settings/RedactedSensitiveText";

function EndpointAccount({
  environmentId,
  provider,
}: {
  environmentId: EnvironmentId;
  provider: ServerProvider;
}) {
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const hubs = instanceHubs(provider, config?.usageLimitSources ?? []);
  const gt = useGT();
  return hubs.some((hub) => hub.kind === "cliproxy") ? (
    <T>The hub picks which of its accounts serves each request.</T>
  ) : (
    gt`Custom API endpoint`
  );
}

export function CodexPickerAccount({
  entry,
  environmentId,
}: {
  entry: ProviderInstanceEntry;
  environmentId: EnvironmentId | null;
}) {
  const gt = useGT();
  const { auth } = entry.snapshot;
  const signedIn = auth.status === "authenticated";
  const email = signedIn && !auth.endpoint ? auth.email : undefined;
  return (
    <div className="flex shrink-0 flex-col gap-0.5 border-t px-3 py-2 text-xs text-muted-foreground">
      <div className="flex min-w-0 items-center gap-2">
        <span className="truncate font-medium text-foreground">
          {entry.displayName.includes("@") ? "Codex" : entry.displayName}
        </span>
        {!auth.endpoint ? (
          <span className="truncate">
            {signedIn
              ? (auth.label ?? (auth.type === "apiKey" ? gt`API key` : gt`Direct`))
              : auth.status === "unauthenticated"
                ? gt`Not signed in`
                : gt`Unknown`}
          </span>
        ) : null}
      </div>
      {auth.endpoint ? (
        <span>
          {environmentId ? (
            <EndpointAccount environmentId={environmentId} provider={entry.snapshot} />
          ) : (
            gt`Custom API endpoint`
          )}
        </span>
      ) : email ? (
        <RedactedSensitiveText
          key={email}
          value={email}
          ariaLabel={gt`Toggle account email visibility`}
          revealTooltip={gt`Click to reveal email`}
          hideTooltip={gt`Click to hide email`}
          className="max-w-full self-start truncate"
        />
      ) : null}
    </div>
  );
}
