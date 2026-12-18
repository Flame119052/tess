import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSignInSource,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { environmentPresentations } from "../../state/presentation";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import {
  useProviderSignInSync,
  useProviderSignInSyncPending,
} from "../usage/useProviderSignInSync";
import { providerSignInSharingSettingsRoute } from "../usage/useProviderSignInSync.logic";
import { SettingsRow } from "./settingsLayout";

export function ProviderReceivingRow({
  environmentId,
  instanceId,
  driver,
  provider,
  source,
  allowed,
  enabled,
  install,
  readOnly,
  save,
}: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly provider: string;
  readonly source: ProviderSignInSource;
  readonly allowed: boolean;
  readonly enabled: boolean;
  readonly install: boolean;
  readonly readOnly: boolean;
  readonly save: (allowed: boolean) => Promise<boolean>;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const machines = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const home =
    source.mode === "home" ? machines.get(source.environmentId)?.entry.target.label : undefined;
  const sync = useProviderSignInSync();
  const target = { environmentId, instanceId, driver };
  const pending = useProviderSignInSyncPending()(target);
  if (source.mode === "off") {
    return (
      <SettingsRow
        title={gt`Receive sign-in`}
        description={gt`Automatic sign-ins are off on this machine.`}
        control={
          <Button
            size="xs"
            variant="outline"
            onClick={() => void navigate(providerSignInSharingSettingsRoute)}
          >{gt`Manage sign-ins`}</Button>
        }
      />
    );
  }
  const change = async (checked: boolean) => {
    if ((await save(checked)) && checked && enabled) await sync(target);
  };
  return (
    <SettingsRow
      title={gt`Receive sign-in`}
      description={
        !allowed
          ? gt`Automatic sign-in is off for this account.`
          : !enabled
            ? gt`Turn on this provider to receive its sign-in.`
            : install
              ? gt`Tess can install this provider here and use the sign-in shared by your machine.`
              : home
                ? gt`Keep this account in sync with ${{ machine: home }}.`
                : source.mode === "home"
                  ? gt`Uses the machine chosen in Provider sign-ins.`
                  : gt`Only your approved machines can update this sign-in.`
      }
      control={
        <div className="flex items-center gap-3">
          {enabled && allowed && !readOnly ? (
            <Button
              size="xs"
              variant="outline"
              disabled={pending}
              aria-busy={pending}
              onClick={() => void sync(target)}
            >
              {pending ? gt`Syncing…` : install ? gt`Install and sync` : gt`Sync sign-in`}
            </Button>
          ) : null}
          <Switch
            checked={allowed}
            disabled={readOnly || pending}
            onCheckedChange={(value) => void change(Boolean(value))}
            aria-label={gt`Receive ${{ provider }} sign-in`}
          />
        </div>
      }
    />
  );
}
