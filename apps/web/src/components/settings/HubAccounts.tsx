import { useAtomValue } from "@effect/atom-react";
import {
  AuthProvidersManageScope,
  type EnvironmentId,
  type UsageLimitSourceAccount,
  type UsageLimitSourceId,
} from "@t3tools/contracts";
import { codexHubSignIn } from "@t3tools/shared/codexSignInUrl";
import { remainingPercent } from "@t3tools/shared/usageLimits";
import { T, useGT, useMessages, Var } from "gt-react";
import { CheckIcon, CopyIcon, ExternalLinkIcon, PlusIcon } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { ensureLocalApi } from "../../localApi";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { toastManager } from "../ui/toast";

const DRIVER_NAMES = new Map<string, string>([
  ["codex", "Codex"],
  ["claudeAgent", "Claude"],
  ["grok", "Grok"],
]);
const SIGN_IN_CHECK_INTERVAL_MS = 2_000;

function tightestRemaining(account: UsageLimitSourceAccount): number | null {
  if (account.usageLimits.unavailable) return null;
  const remaining = account.usageLimits.windows.map(remainingPercent);
  return remaining.length === 0 ? null : Math.min(...remaining);
}

/** A step's outcome, as the view needs it: the value, or why it failed in words to show. */
export type HubStep<A> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly message: string };

export interface HubAccountActions {
  readonly start: () => Promise<HubStep<{ readonly url: string; readonly state: string }>>;
  readonly check: (
    state: string,
    redirectUrl?: string,
  ) => Promise<HubStep<"waiting" | "complete" | "failed">>;
  readonly remove: (account: UsageLimitSourceAccount) => Promise<HubStep<void>>;
  readonly openExternal: (url: string) => void;
}

/** An older host still lists a hub's accounts and their bars, but cannot add or remove one. */
export function canManageHubAccounts(
  capabilities: { readonly hubAccountManagement?: boolean | undefined } | undefined,
  readOnly: boolean,
  hasScope: boolean,
): boolean {
  return hasScope && !readOnly && capabilities?.hubAccountManagement === true;
}

/** The accounts a hub pools, as the hub lists them; the hub, not Tess, picks one per request. */
export function HubAccounts({
  environmentId,
  sourceId,
  hubLabel,
  readOnly,
}: {
  readonly environmentId: EnvironmentId;
  readonly sourceId: UsageLimitSourceId;
  readonly hubLabel: string;
  readonly readOnly: boolean;
}) {
  const m = useMessages();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const snapshot = config?.usageLimitSources?.find((source) => source.id === sourceId);
  const hasScope = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const canManage = canManageHubAccounts(config?.environment.capabilities, readOnly, hasScope);
  const start = useAtomCommand(serverEnvironment.startHubSignIn, { reportFailure: false });
  const check = useAtomCommand(serverEnvironment.checkHubSignIn, { reportFailure: false });
  const remove = useAtomCommand(serverEnvironment.removeHubAccount, { reportFailure: false });
  const actions: HubAccountActions = {
    start: async () => {
      const result = await start({ environmentId, input: { sourceId } });
      return result._tag === "Failure"
        ? { ok: false, message: formatEnvironmentQueryError(result.cause, m) }
        : { ok: true, value: result.value };
    },
    check: async (state, redirectUrl) => {
      const result = await check({
        environmentId,
        input: { sourceId, state, ...(redirectUrl === undefined ? {} : { redirectUrl }) },
      });
      return result._tag === "Failure"
        ? { ok: false, message: formatEnvironmentQueryError(result.cause, m) }
        : { ok: true, value: result.value.status };
    },
    remove: async (account) => {
      const result = await remove({
        environmentId,
        input: {
          sourceId,
          accountId: account.id,
          ...(account.email ? { email: account.email } : {}),
        },
      });
      return result._tag === "Failure"
        ? { ok: false, message: formatEnvironmentQueryError(result.cause, m) }
        : { ok: true, value: undefined };
    },
    openExternal: (url) => void ensureLocalApi().shell.openExternal(url),
  };
  return (
    <HubAccountsView
      hubLabel={hubLabel}
      accounts={snapshot?.accounts ?? []}
      listed={snapshot !== undefined}
      error={snapshot?.error}
      canManage={canManage}
      actions={actions}
    />
  );
}

export function HubAccountsView({
  hubLabel,
  accounts,
  listed,
  error,
  canManage,
  actions,
}: {
  readonly hubLabel: string;
  readonly accounts: ReadonlyArray<UsageLimitSourceAccount>;
  readonly listed: boolean;
  readonly error: string | undefined;
  readonly canManage: boolean;
  readonly actions: HubAccountActions;
}) {
  const gt = useGT();
  const { begin, dialog } = useHubSignIn(hubLabel, actions);

  return (
    <div className="grid gap-2 px-4 pb-3">
      {accounts.length > 0 ? (
        <ul className="grid gap-1.5" aria-label={gt`Accounts on ${{ hub: hubLabel }}`}>
          {accounts.map((account) => (
            <HubAccountRow
              key={`${account.driver}:${account.id}`}
              account={account}
              onRemove={canManage ? actions.remove : null}
            />
          ))}
        </ul>
      ) : listed && !error ? (
        <p className="text-xs text-muted-foreground">
          <T>No accounts on this hub yet.</T>
        </p>
      ) : null}
      {error ? <p className="text-xs text-destructive-foreground">{error}</p> : null}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-muted-foreground">
          <T>The hub picks which of its accounts serves each request.</T>
        </p>
        {canManage ? (
          <Button size="xs" variant="outline" onClick={() => void begin()}>
            <PlusIcon className="size-3" aria-hidden />
            <T>Add Codex account</T>
          </Button>
        ) : null}
      </div>
      {dialog}
    </div>
  );
}

function HubAccountRow({
  account,
  onRemove,
}: {
  readonly account: UsageLimitSourceAccount;
  readonly onRemove: HubAccountActions["remove"] | null;
}) {
  const gt = useGT();
  const name = account.email ?? account.id;
  const remaining = tightestRemaining(account);
  const driverName = DRIVER_NAMES.get(account.driver) ?? String(account.driver);
  return (
    <li className="flex items-center gap-3 rounded-md border border-border/70 px-3 py-2">
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm text-foreground">{name}</div>
        <div className="truncate text-xs text-muted-foreground">
          {account.plan ? `${driverName} · ${account.plan}` : driverName}
        </div>
      </div>
      <div className="flex w-28 shrink-0 flex-col gap-1">
        {remaining === null ? (
          <span className="text-xs text-muted-foreground">
            <T>No reading</T>
          </span>
        ) : (
          <>
            <div
              role="meter"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(remaining)}
              aria-label={gt`${{ account: name }} remaining`}
              className="h-1.5 overflow-hidden rounded-full bg-muted"
            >
              <div className="h-full rounded-full bg-primary" style={{ width: `${remaining}%` }} />
            </div>
            <span className="text-xs tabular-nums text-muted-foreground">
              <T>
                <Var>{Math.round(remaining)}</Var>% left
              </T>
            </span>
          </>
        )}
      </div>
      {onRemove ? <RemoveHubAccountButton account={account} onRemove={onRemove} /> : null}
    </li>
  );
}

function RemoveHubAccountButton({
  account,
  onRemove,
}: {
  readonly account: UsageLimitSourceAccount;
  readonly onRemove: HubAccountActions["remove"];
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const name = account.email ?? account.id;
  const confirm = async () => {
    setPending(true);
    const result = await onRemove(account);
    setPending(false);
    setOpen(false);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Couldn't remove ${{ account: name }}`,
        description: result.message,
      });
    }
  };

  return (
    <>
      <Button
        size="xs"
        variant="ghost"
        aria-label={gt`Remove ${{ account: name }} from the hub`}
        onClick={() => setOpen(true)}
      >
        <T>Remove</T>
      </Button>
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>
                Remove <Var>{name}</Var> from the hub?
              </T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <T>
                The hub deletes this sign-in and stops using the account for every app that uses the
                hub. Sign in again to add it back.
              </T>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button variant="destructive" disabled={pending} onClick={() => void confirm()}>
              {pending ? <T>Removing…</T> : <T>Remove</T>}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}

type SignIn =
  | { readonly phase: "starting" }
  | { readonly phase: "waiting" | "finishing"; readonly url: string; readonly state: string }
  | { readonly phase: "failed"; readonly message: string };

function useHubSignIn(hubLabel: string, actions: HubAccountActions) {
  const gt = useGT();
  const formId = useId();
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  const [signIn, setSignIn] = useState<SignIn | null>(null);
  const [callbackUrl, setCallbackUrl] = useState("");
  // Counts attempts, so an answer that lands after a close or a restart changes nothing.
  const attempt = useRef(0);

  const close = () => {
    attempt.current += 1;
    setSignIn(null);
  };
  const finished = () => {
    close();
    toastManager.add({ type: "success", title: gt`Account added to ${{ hub: hubLabel }}` });
  };

  const begin = async () => {
    const current = ++attempt.current;
    setSignIn({ phase: "starting" });
    setCallbackUrl("");
    const result = await actions.start();
    if (current !== attempt.current) return;
    if (!result.ok) {
      setSignIn({ phase: "failed", message: result.message });
      return;
    }
    // An older host hands the hub's page through unchecked, so this client checks it too.
    const opened = codexHubSignIn(result.value.url, result.value.state);
    setSignIn(
      opened === undefined
        ? {
            phase: "failed",
            message: gt`This hub's sign-in link is not OpenAI's own sign-in page, so it was not opened.`,
          }
        : { phase: "waiting", url: opened.url, state: opened.state },
    );
  };

  const settle = (current: number, status: "waiting" | "complete" | "failed") => {
    if (current !== attempt.current) return;
    if (status === "complete") finished();
    else if (status === "failed") {
      setSignIn({ phase: "failed", message: gt`The sign-in did not finish. Start it again.` });
    }
  };

  const waitingState = signIn?.phase === "waiting" ? signIn.state : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the hub receives the browser's callback on its own, so only asking it shows when the sign-in finished
  useEffect(() => {
    if (waitingState === null) return;
    const current = attempt.current;
    const timer = window.setInterval(() => {
      void actions.check(waitingState).then((result) => {
        if (result.ok) settle(current, result.value);
      });
    }, SIGN_IN_CHECK_INTERVAL_MS);
    return () => window.clearInterval(timer);
  });

  const submit = async () => {
    if (signIn?.phase !== "waiting" || callbackUrl.trim().length === 0) return;
    const current = attempt.current;
    const { url, state } = signIn;
    setSignIn({ phase: "finishing", url, state });
    const result = await actions.check(state, callbackUrl.trim());
    if (current !== attempt.current) return;
    if (!result.ok) {
      setSignIn({ phase: "waiting", url, state });
      toastManager.add({
        type: "error",
        title: gt`Couldn't finish the sign-in`,
        description: result.message,
      });
      return;
    }
    if (result.value === "waiting") setSignIn({ phase: "waiting", url, state });
    settle(current, result.value);
  };

  const url = signIn?.phase === "waiting" || signIn?.phase === "finishing" ? signIn.url : null;
  const dialog = (
    <Dialog
      open={signIn !== null}
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{gt`Add a Codex account to ${{ hub: hubLabel }}`}</DialogTitle>
          <DialogDescription>
            <T>
              Sign in with the ChatGPT account to add. The hub keeps its sign-in, and this dialog
              closes when the hub has it.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {signIn?.phase === "starting" ? (
            <p className="text-sm text-muted-foreground">
              <T>Starting the sign-in…</T>
            </p>
          ) : null}
          {url !== null ? (
            <form
              id={formId}
              className="grid gap-4"
              onSubmit={(event) => {
                event.preventDefault();
                void submit();
              }}
            >
              <div className="flex flex-wrap gap-2">
                <Button variant="outline" size="sm" onClick={() => actions.openExternal(url)}>
                  <ExternalLinkIcon aria-hidden />
                  <T>Open sign-in page</T>
                </Button>
                <Button variant="ghost" size="sm" onClick={() => copyToClipboard(url)}>
                  {isCopied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
                  <T>Copy link</T>
                </Button>
              </div>
              <label className="grid gap-1.5 text-sm">
                <T>
                  If the browser ends on a page that doesn't load, paste that page's address here
                </T>
                <Input
                  inputMode="url"
                  autoComplete="off"
                  spellCheck={false}
                  value={callbackUrl}
                  maxLength={16_384}
                  disabled={signIn?.phase === "finishing"}
                  onChange={(event) => setCallbackUrl(event.target.value)}
                />
              </label>
            </form>
          ) : null}
          {signIn?.phase === "failed" ? (
            <p role="alert" className="text-sm text-destructive-foreground">
              {signIn.message}
            </p>
          ) : null}
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button variant="outline" onClick={close}>
            <T>Cancel</T>
          </Button>
          {signIn?.phase === "failed" ? (
            <Button onClick={() => void begin()}>
              <T>Try again</T>
            </Button>
          ) : (
            <Button
              type="submit"
              form={formId}
              disabled={url === null || signIn?.phase === "finishing" || !callbackUrl.trim()}
            >
              <T>Finish sign-in</T>
            </Button>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );

  return { begin, dialog };
}
