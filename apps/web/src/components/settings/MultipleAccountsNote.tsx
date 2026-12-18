import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProviderDriverKind } from "@t3tools/contracts";
import { T, Var } from "gt-react";
import { InfoIcon } from "lucide-react";

import { serverEnvironment } from "../../state/server";
import { Alert, AlertAction, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";

const CLIPROXY_HUB_DOCS_URL =
  "https://github.com/Flame119052/tess/blob/main/docs/user/usage.md#connect-a-cliproxyapi-hub";

const PROVIDER_NAMES = new Map<string, string>([
  ["codex", "Codex"],
  ["claudeAgent", "Claude"],
]);

export function useHasSignedInAccount(
  environmentId: EnvironmentId,
  driver: ProviderDriverKind,
): boolean {
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId));
  return (
    PROVIDER_NAMES.has(driver) &&
    (providers?.some(
      (provider) => provider.driver === driver && provider.auth.status === "authenticated",
    ) ??
      false)
  );
}

/** Shown while adding a Claude or Codex account when the environment already has one signed in. */
export function MultipleAccountsNote({
  environmentId,
  driver,
  onAddHub,
}: {
  readonly environmentId: EnvironmentId;
  readonly driver: ProviderDriverKind;
  readonly onAddHub: (() => void) | null;
}) {
  const hasSignedInAccount = useHasSignedInAccount(environmentId, driver);
  const providerName = PROVIDER_NAMES.get(driver);
  if (!hasSignedInAccount || providerName === undefined) return null;
  return (
    <Alert variant="info" role="note">
      <InfoIcon aria-hidden />
      <AlertDescription>
        <p>
          <T>
            For more <Var>{providerName}</Var> accounts, sign them in to a CLIProxyAPI hub and
            connect the hub here.{" "}
            <a
              href={CLIPROXY_HUB_DOCS_URL}
              target="_blank"
              rel="noreferrer"
              className="underline underline-offset-2 hover:text-foreground"
            >
              How it works
            </a>
          </T>
        </p>
      </AlertDescription>
      {onAddHub ? (
        <AlertAction>
          <Button size="xs" variant="outline" onClick={onAddHub}>
            <T>Connect a hub</T>
          </Button>
        </AlertAction>
      ) : null}
    </Alert>
  );
}
