import { useAtomValue } from "@effect/atom-react";
import { AuthOrchestrationOperateScope, type TessActivityStatusResponse } from "@t3tools/contracts";
import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import {
  getTessRuntimeActivity,
  setTessRuntimeActivityEnabled,
  listTessRuntimeActivity,
  pauseTessRuntimeActivity,
  resumeTessRuntimeActivity,
  excludeTessRuntimeActivityApp,
  includeTessRuntimeActivityApp,
  deleteTessRuntimeActivity,
} from "@t3tools/client-runtime/tess-runtime";
import * as Option from "effect/Option";
import { useEffect, useState } from "react";
import { useGT } from "gt-react";
import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { useEnvironmentScope, usePreparedConnection } from "../../state/session";
import { formatBytes } from "../../lib/formatBytes";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { SettingsAppPicker } from "./SettingsAppPicker";
import { PrivacySwitches } from "./TessSettingsPage";
import { TessMindSettingsBody } from "./TessMindSettingsPanel";
import { TessPrivacySettingsSection } from "./TessPrivacySettingsSection";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";

export function AwarenessSettingsPage() {
  const gt = useGT();
  const environmentId = useAtomValue(primaryEnvironmentIdAtom);
  const prepared = Option.getOrNull(usePreparedConnection(environmentId));
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  return (
    <SettingsPageContainer>
      <div className="px-3 sm:px-4">
        <h1 className="font-tess-display text-2xl">{gt`Awareness & privacy`}</h1>
        <p className="text-sm text-muted-foreground">{gt`Decide what Tess notices and remembers. Pause whenever you need privacy.`}</p>
      </div>
      {prepared ? (
        <ActivitySettings key={environmentId} prepared={prepared} canOperate={canOperate} />
      ) : (
        <SettingsSection
          title={gt`Context awareness`}
          description={gt`Connect to your server to manage awareness.`}
        >
          {null}
        </SettingsSection>
      )}
      <SettingsSection title={gt`Notifications`}>
        <PrivacySwitches prepared={prepared} />
      </SettingsSection>
      <SettingsSection
        title={gt`Memory`}
        description={gt`Review, edit, or forget what Tess remembers.`}
      >
        <div className="space-y-4 px-3 py-3 sm:px-4">
          <TessMindSettingsBody area="privacy" />
        </div>
      </SettingsSection>
      <TessPrivacySettingsSection prepared={prepared} />
    </SettingsPageContainer>
  );
}

function ActivitySettings({
  prepared,
  canOperate,
}: {
  readonly prepared: PreparedConnection;
  readonly canOperate: boolean;
}) {
  const gt = useGT();
  const [data, setData] = useState<TessActivityStatusResponse | null>(null);
  const [suggestions, setSuggestions] = useState<readonly string[]>([]);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [error, setError] = useState<string | null>(null);
  const [confirmErase, setConfirmErase] = useState(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads awareness status and recent apps from the connected server
  useEffect(() => {
    let active = true;
    const load = () => {
      void getTessRuntimeActivity(prepared)
        .then((next) => {
          if (active) {
            setData(next);
            setNow(Date.now());
            setError(null);
          }
        })
        .catch((cause: unknown) => {
          if (active) setError(cause instanceof Error ? cause.message : String(cause));
        });
    };
    load();
    void listTessRuntimeActivity(prepared, { limit: 100 })
      .then((next) => {
        if (active)
          setSuggestions([
            ...new Set(next.entries.map((entry) => entry.bundleId ?? entry.appName)),
          ]);
      })
      .catch(() => undefined);
    window.addEventListener("focus", load);
    return () => {
      active = false;
      window.removeEventListener("focus", load);
    };
  }, [prepared]);
  const act = async (work: () => Promise<unknown>) => {
    if (!canOperate || busy) return;
    setBusy(true);
    setError(null);
    try {
      await work();
      setData(await getTessRuntimeActivity(prepared));
      setNow(Date.now());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };
  const status = data?.status;
  const pausedUntil = status?.settings.pausedUntil;
  const paused = pausedUntil != null && Date.parse(pausedUntil) > now;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refreshes the server state once a timed awareness pause expires
  useEffect(() => {
    if (!pausedUntil) return;
    const delay = Date.parse(pausedUntil) - Date.now();
    if (delay <= 0) return;
    const timer = window.setTimeout(() => {
      setNow(Date.now());
      void getTessRuntimeActivity(prepared)
        .then(setData)
        .catch((cause: unknown) =>
          setError(cause instanceof Error ? cause.message : String(cause)),
        );
    }, delay + 100);
    return () => window.clearTimeout(timer);
  }, [pausedUntil, prepared]);
  const disabled = !canOperate || busy || !status;
  const pause = (durationMs: number) =>
    void act(() => pauseTessRuntimeActivity(prepared, { durationMs }));
  return (
    <>
      <SettingsSection
        id="activity-awareness"
        title={gt`Context awareness`}
        description={gt`Choose whether Tess records activity on the connected machine. Timed pauses keep your preference and resume automatically.`}
      >
        <SettingsRow
          title={gt`Context awareness`}
          description={
            status
              ? paused
                ? gt`Paused until ${{ time: new Date(pausedUntil ?? "").toLocaleString() }}.`
                : status.recording
                  ? gt`Recording activity.`
                  : (status.permissionDetail ?? gt`Activity recording is not running.`)
              : gt`Loading awareness status…`
          }
          control={
            <Switch
              aria-label={gt`Context awareness`}
              disabled={disabled}
              checked={status?.settings.enabled === true}
              onCheckedChange={(enabled) =>
                void act(() => setTessRuntimeActivityEnabled(prepared, { enabled }))
              }
            />
          }
        />
        <SettingsRow
          title={gt`Take a break`}
          control={
            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                variant="outline"
                disabled={disabled}
                onClick={() => pause(3_600_000)}
              >{gt`Pause for 1 hour`}</Button>
              <Button
                size="sm"
                variant="outline"
                disabled={disabled}
                onClick={() => {
                  const tomorrow = new Date();
                  tomorrow.setHours(24, 0, 0, 0);
                  pause(Math.min(86_400_000, Math.max(1000, tomorrow.getTime() - Date.now())));
                }}
              >{gt`Pause until tomorrow`}</Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={disabled || !paused}
                onClick={() => void act(() => resumeTessRuntimeActivity(prepared))}
              >{gt`Resume now`}</Button>
            </div>
          }
        />
        {error ? <SettingsRow title={gt`Awareness is unavailable`} description={error} /> : null}
      </SettingsSection>
      <SettingsSection
        title={gt`Apps never recorded`}
        description={gt`Exclude an app by name or bundle identifier. This stops future recording; existing history stays until you erase it.`}
      >
        <SettingsAppPicker
          apps={status?.settings.excludedApps ?? []}
          suggestions={suggestions}
          disabled={disabled}
          onAdd={(app) => void act(() => excludeTessRuntimeActivityApp(prepared, { app }))}
          onRemove={(app) => void act(() => includeTessRuntimeActivityApp(prepared, { app }))}
        />
      </SettingsSection>
      {status ? (
        <SettingsSection title={gt`Awareness history`}>
          <SettingsRow
            title={gt`Retention`}
            description={gt`Activity is kept for ${{ days: status.settings.retentionDays }} days.`}
          />
          <SettingsRow title={gt`Storage used`} description={formatBytes(status.storageBytes)} />
          <SettingsRow
            title={gt`Erase awareness history`}
            description={
              confirmErase
                ? gt`Erase all recorded activity on this machine? This cannot be undone.`
                : gt`Erases the activity timeline. Saved memories are managed separately below.`
            }
            control={
              <div className="flex gap-2">
                <Button
                  size="sm"
                  variant="destructive-outline"
                  disabled={disabled}
                  onClick={() => {
                    if (!confirmErase) {
                      setConfirmErase(true);
                      return;
                    }
                    void act(async () => {
                      await deleteTessRuntimeActivity(prepared, { all: true });
                      setConfirmErase(false);
                    });
                  }}
                >
                  {confirmErase ? gt`Confirm erase history` : gt`Erase history`}
                </Button>
                {confirmErase ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => setConfirmErase(false)}
                  >{gt`Cancel`}</Button>
                ) : null}
              </div>
            }
          />
        </SettingsSection>
      ) : null}
    </>
  );
}
