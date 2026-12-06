import { useAtomValue } from "@effect/atom-react";
import { T, useGT } from "gt-react";
import { ShieldCheckIcon, XIcon } from "lucide-react";

import { serverEnvironment } from "~/state/server";
import { primaryEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { useAtomCommand } from "~/state/use-atom-command";
import { useEnvironmentQuery } from "~/state/query";
import { Button } from "./ui/button";

/** Live host-owned verification prompt: the native camera/Touch ID interaction may outlive the invoking MCP call. */
export function IdentityVerificationPrompt() {
  const gt = useGT();
  const environmentId = useAtomValue(primaryEnvironmentIdAtom);
  const snapshot = useEnvironmentQuery(
    environmentId === null
      ? null
      : serverEnvironment.identityRequests({ environmentId, input: {} }),
  );
  const cancel = useAtomCommand(serverEnvironment.identityCancel, {
    label: "cancel identity verification",
    reportFailure: false,
  });
  const request = snapshot.data?.requests[0];
  if (environmentId === null || request === undefined) return null;

  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-5 z-50 flex justify-center px-4">
      <section
        aria-live="polite"
        aria-label={gt("Identity verification in progress")}
        className="pointer-events-auto flex w-full max-w-xl items-start gap-3 rounded-xl border border-border bg-popover/95 p-4 shadow-xl backdrop-blur"
      >
        <span className="mt-0.5 rounded-full bg-primary/10 p-2 text-primary">
          <ShieldCheckIcon aria-hidden className="size-5" />
        </span>
        <div className="min-w-0 flex-1">
          <h2 className="text-sm font-semibold text-foreground">
            <T>Verify it’s you</T>
          </h2>
          <p className="mt-1 text-sm text-foreground/90">
            <T>An agent is asking to continue with:</T>{" "}
            <span className="font-medium">{request.action}</span>
          </p>
          <p className="mt-1 line-clamp-3 text-xs text-muted-foreground">{request.reason}</p>
          {request.challenge !== "none" && (
            <p className="mt-1 text-xs text-muted-foreground">
              {request.challenge === "blink"
                ? gt("Challenge: blink naturally")
                : gt("Challenge: turn your head slightly")}
            </p>
          )}
          <p className="mt-2 text-xs text-muted-foreground">
            <T>
              Use the camera or Touch ID prompt on this machine, or cancel the sensitive action.
            </T>
          </p>
        </div>
        <Button
          size="sm"
          variant="outline"
          onClick={() => void cancel({ environmentId, input: { requestId: request.requestId } })}
        >
          <XIcon aria-hidden />
          <T>Cancel</T>
        </Button>
      </section>
    </div>
  );
}
