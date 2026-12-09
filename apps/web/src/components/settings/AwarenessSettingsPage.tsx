import { useAtomValue } from "@effect/atom-react";
import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import {
  deleteTessRuntimeActivity,
  excludeTessRuntimeActivityApp,
  getTessRuntimeActivity,
  includeTessRuntimeActivityApp,
  listTessRuntimeActivity,
  pauseTessRuntimeActivity,
  resumeTessRuntimeActivity,
  setTessRuntimeActivityEnabled,
} from "@t3tools/client-runtime/tess-runtime";
import { AuthOrchestrationOperateScope, type TessActivityStatusResponse } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { useGT } from "gt-react";
import { useEffect, useState } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { formatBytes } from "../../lib/formatBytes";
import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { useEnvironmentScope, usePreparedConnection } from "../../state/session";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { AwarenessAppList } from "./AwarenessAppList";
import { FoldedSettingsSection } from "./FoldedSettingsSection";
import { TessMindSettingsBody } from "./TessMindSettingsPanel";
import { TessPrivacySettingsSection } from "./TessPrivacySettingsSection";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const TOMORROW_MINIMUM_MS = 60_000;

const untilTomorrowMs = () => {
  const tomorrow = new Date();
  tomorrow.setHours(24, 0, 0, 0);
  return Math.min(DAY_MS, Math.max(TOMORROW_MINIMUM_MS, tomorrow.getTime() - Date.now()));
};

const pauseTimeText = (pausedUntil: string) =>
  new Date(pausedUntil).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

export function AwarenessSettingsPage() {
  const gt = useGT();
  const environmentId = useAtomValue(primaryEnvironmentIdAtom);
  const prepared = Option.getOrNull(usePreparedConnection(environmentId));
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const simple = useClientSettings((settings) => settings.interfaceMode) === "simple";
  return (
    <SettingsPageContainer>
      <div className="px-3 sm:px-4">
        <h1 className="font-tess-display text-2xl">{gt`Awareness & privacy`}</h1>
        <p className="text-sm text-muted-foreground">
          {gt`What Tess notices on this computer, and how long she keeps it. You can pause or erase it at any time.`}
        </p>
      </div>
      <ActivitySettings
        key={environmentId ?? "no-environment"}
        prepared={prepared}
        canOperate={canOperate}
      />
      <FoldedSettingsSection
        id="awareness-memory"
        title={gt`What Tess remembers`}
        summary={gt`Review, edit, or forget saved memories`}
      >
        <div className="px-3 py-3 sm:px-4">
          <TessMindSettingsBody area="privacy" />
        </div>
      </FoldedSettingsSection>
      {simple ? null : <TessPrivacySettingsSection prepared={prepared} />}
    </SettingsPageContainer>
  );
}

function ActivitySettings({
  prepared,
  canOperate,
}: {
  readonly prepared: PreparedConnection | null;
  readonly canOperate: boolean;
}) {
  const gt = useGT();
  const [data, setData] = useState<TessActivityStatusResponse | null>(null);
  const [suggestions, setSuggestions] = useState<readonly string[]>([]);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [error, setError] = useState<string | null>(null);
  const [confirmErase, setConfirmErase] = useState(false);
  const [erased, setErased] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads awareness status and recent apps from the connected server
  useEffect(() => {
    if (!prepared) return;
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

  const status = prepared ? data?.status : undefined;
  const pausedUntil = status?.settings.pausedUntil;
  const paused = pausedUntil != null && Date.parse(pausedUntil) > now;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refreshes server state once a timed awareness pause expires
  useEffect(() => {
    if (!prepared || !pausedUntil) return;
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

  const act = async (work: (connection: PreparedConnection) => Promise<unknown>) => {
    if (!prepared || !canOperate || busy) return false;
    setBusy(true);
    setError(null);
    setErased(false);
    try {
      await work(prepared);
      setData(await getTessRuntimeActivity(prepared));
      setNow(Date.now());
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const disabled = prepared === null || !canOperate || busy || !status;
  const canPause = !disabled && status?.settings.enabled === true;
  const retentionDays = status?.settings.retentionDays ?? 0;
  const retentionText =
    retentionDays === 1
      ? gt`Activity is kept for one day.`
      : gt`Activity is kept for ${{ days: retentionDays }} days.`;
  const stateText = !status
    ? error
      ? gt`Awareness is unavailable right now.`
      : gt`Checking awareness…`
    : !status.settings.enabled
      ? gt`Off. Tess isn't noticing anything on this computer.`
      : paused
        ? gt`Paused until ${{ time: pauseTimeText(pausedUntil ?? "") }}.`
        : status.recording
          ? gt`On. Tess is noticing which app you use.`
          : (status.permissionDetail ?? gt`On, but this computer isn't sharing activity yet.`);
  const eraseState = erased
    ? gt`Erased. Nothing from this computer is in her activity history.`
    : status
      ? gt`${{ count: status.eventCount }} records · ${{ size: formatBytes(status.storageBytes) }} on this computer.`
      : gt`Checking what is stored…`;

  return (
    <>
      <SettingsSection
        id="activity-awareness"
        title={gt`Awareness`}
        description={
          prepared === null
            ? gt`Connect to your server to manage awareness.`
            : !canOperate
              ? gt`This connection can view awareness but not change it.`
              : gt`Tess notices which app you use so she can help. Turn this off and she stops looking.`
        }
      >
        <SettingsRow
          title={gt`Awareness`}
          description={stateText}
          control={
            <Switch
              aria-label={gt`Awareness`}
              disabled={disabled}
              checked={status?.settings.enabled === true}
              onCheckedChange={(enabled) =>
                void act((connection) => setTessRuntimeActivityEnabled(connection, { enabled }))
              }
            />
          }
        />
        <SettingsRow
          title={gt`Pause for…`}
          description={gt`Stop noticing for a while. Awareness turns back on by itself.`}
          control={
            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                variant="outline"
                disabled={!canPause}
                onClick={() =>
                  void act((connection) =>
                    pauseTessRuntimeActivity(connection, { durationMs: HOUR_MS }),
                  )
                }
              >{gt`1 hour`}</Button>
              <Button
                size="sm"
                variant="outline"
                disabled={!canPause}
                onClick={() =>
                  void act((connection) =>
                    pauseTessRuntimeActivity(connection, { durationMs: untilTomorrowMs() }),
                  )
                }
              >{gt`Until tomorrow`}</Button>
              {paused && status?.settings.enabled === true ? (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={disabled}
                  onClick={() => void act((connection) => resumeTessRuntimeActivity(connection))}
                >{gt`Resume now`}</Button>
              ) : null}
            </div>
          }
        />
        {error ? <SettingsRow title={gt`Awareness couldn't save`} description={error} /> : null}
      </SettingsSection>

      <SettingsSection
        id="awareness-apps"
        title={gt`Apps Tess never records`}
        description={gt`Tess skips these apps completely. She can't see their windows, pages, or text.`}
      >
        {status ? (
          <AwarenessAppList
            apps={status.settings.excludedApps}
            suggestions={suggestions}
            disabled={disabled}
            onAdd={(app) =>
              void act((connection) => excludeTessRuntimeActivityApp(connection, { app }))
            }
            onRemove={(apps) =>
              void act(async (connection) => {
                for (const app of apps) {
                  await includeTessRuntimeActivityApp(connection, { app });
                }
              })
            }
          />
        ) : (
          <p className="px-3 py-3 text-sm text-muted-foreground">
            {prepared ? gt`Checking apps…` : gt`Connect to your server to manage apps.`}
          </p>
        )}
      </SettingsSection>

      <SettingsSection
        id="awareness-retention"
        title={gt`How long Tess keeps what she saw`}
        description={gt`Older activity is deleted automatically.`}
      >
        <SettingsRow
          title={gt`Keep activity for`}
          description={status ? retentionText : gt`Checking how long activity is kept…`}
          status={gt`Choosing a different length is coming soon.`}
          control={
            status ? (
              <Select value={String(retentionDays)} disabled>
                <SelectTrigger size="sm" aria-label={gt`Keep activity for`}>
                  <SelectValue>{gt`${{ days: retentionDays }} days`}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value={String(retentionDays)}>
                    {gt`${{ days: retentionDays }} days`}
                  </SelectItem>
                </SelectPopup>
              </Select>
            ) : null
          }
        />
      </SettingsSection>

      <SettingsSection
        id="awareness-erase"
        title={gt`Erase everything Tess has seen`}
        description={gt`Deletes every activity record on this computer. Saved memories stay until you forget them below.`}
      >
        <SettingsRow
          title={gt`Activity history`}
          description={
            confirmErase
              ? gt`Delete every activity record on this computer? This cannot be undone.`
              : eraseState
          }
          control={
            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                variant={confirmErase ? "destructive" : "destructive-outline"}
                disabled={disabled}
                onClick={() => {
                  if (!confirmErase) {
                    setConfirmErase(true);
                    setErased(false);
                    return;
                  }
                  void act((connection) =>
                    deleteTessRuntimeActivity(connection, { all: true }),
                  ).then((saved) => {
                    if (!saved) return;
                    setConfirmErase(false);
                    setErased(true);
                  });
                }}
              >
                {confirmErase ? gt`Erase everything now` : gt`Erase everything`}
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
    </>
  );
}
