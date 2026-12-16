import { watchPrivacy } from "../desk/privacyRefresh";
import { SettingsDetails } from "../desk/SettingsDetails";
import { studio } from "../desk/experiment";
import {
  actOnTessRuntimeOverheard,
  actOnTessRuntimeTurnQueue,
  clearTessRuntimeNotifications,
  compactTessRuntimeSessionArchives,
  eraseTessRuntimeIncident,
  getTessRuntimeNotifications,
  getTessRuntimeTurnQueue,
  listTessRuntimeErasureTombstones,
  listTessRuntimeOverheard,
  listTessRuntimeSessions,
  markTessRuntimeNotificationsRead,
  pinTessRuntimeSessionArchive,
  setTessRuntimeNotificationsMuted,
  streamTessRuntimeErasureEvents,
  streamTessRuntimeNotificationEvents,
  streamTessRuntimeOverheardEvents,
  streamTessRuntimeTurn,
  streamTessRuntimeTurnQueueEvents,
} from "@t3tools/client-runtime/tess-runtime";
import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import type {
  TessEraseResponse,
  TessErasureTombstone,
  TessNotificationQueueState,
  TessOverheardItem,
  TessSessionArchiveSummary,
  TessTurnQueueState,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useEffect, useState } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));
const notifyError = (title: string, error: unknown) =>
  toastManager.add({ type: "error", title, description: errorMessage(error) });

export function TessPrivacySettingsSection({
  prepared,
}: {
  readonly prepared: PreparedConnection | null;
}) {
  const gt = useGT();
  const updateSettings = useUpdateScopedSettings();
  const settings = useScopedSettings();
  const priority = settings.tessRuntime.turnQueuePriority;
  const ramCapMb = settings.tessRuntime.voiceRamCapMb;
  const storageCapMb = settings.tessRuntime.voiceStorageCapMb;
  const [ramCapDraft, setRamCapDraft] = useState(String(ramCapMb));
  const [storageCapDraft, setStorageCapDraft] = useState(String(storageCapMb));
  const [notifications, setNotifications] = useState<TessNotificationQueueState | null>(null);
  const [queue, setQueue] = useState<TessTurnQueueState | null>(null);
  const [sessions, setSessions] = useState<readonly TessSessionArchiveSummary[]>([]);
  const [overheard, setOverheard] = useState<readonly TessOverheardItem[]>([]);
  const [tombstones, setTombstones] = useState<readonly TessErasureTombstone[]>([]);
  const [typedDraft, setTypedDraft] = useState("");
  const [eraseSessionId, setEraseSessionId] = useState("");
  const [eraseToken, setEraseToken] = useState("");
  const [erasePreview, setErasePreview] = useState<Extract<
    TessEraseResponse,
    { phase: "preview" }
  > | null>(null);
  const [eraseResult, setEraseResult] = useState<Extract<
    TessEraseResponse,
    { phase: "confirm" }
  > | null>(null);

  const refresh = useStableCallback(async () => {
    if (!prepared) return;
    const [nextNotifications, nextQueue, nextSessions, nextOverheard, nextTombstones] =
      await Promise.all([
        getTessRuntimeNotifications(prepared).catch(() => null),
        getTessRuntimeTurnQueue(prepared).catch(() => null),
        listTessRuntimeSessions(prepared).catch(() => null),
        listTessRuntimeOverheard(prepared).catch(() => null),
        listTessRuntimeErasureTombstones(prepared).catch(() => null),
      ]);
    if (nextNotifications) setNotifications(nextNotifications.state);
    if (nextQueue) setQueue(nextQueue.state);
    if (nextSessions) setSessions(nextSessions.sessions);
    if (nextOverheard) setOverheard(nextOverheard.items);
    if (nextTombstones) setTombstones(nextTombstones.tombstones);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads server privacy state when the environment connects
  useEffect(() => {
    if (!prepared) return;
    if (studio) return watchPrivacy(refresh);
    void refresh();
    let cancelled = false;
    const aborts: Array<() => void> = [];
    const subscribe = (
      open: (input: {
        prepared: PreparedConnection;
      }) => Promise<{ events: AsyncIterable<unknown>; abort: () => void }>,
    ) => {
      void open({ prepared })
        .then(async (stream) => {
          if (cancelled) {
            stream.abort();
            return;
          }
          aborts.push(stream.abort);
          const iterator = stream.events[Symbol.asyncIterator]();
          for (;;) {
            const next = await iterator.next();
            if (next.done || cancelled) break;
            void refresh();
          }
        })
        .catch(() => undefined);
    };
    subscribe(streamTessRuntimeNotificationEvents);
    subscribe(streamTessRuntimeTurnQueueEvents);
    subscribe(streamTessRuntimeOverheardEvents);
    subscribe(streamTessRuntimeErasureEvents);
    return () => {
      cancelled = true;
      for (const abort of aborts) abort();
    };
  }, [prepared, refresh]);

  if (!prepared) return null;

  const run = (title: string, action: () => Promise<unknown>) => {
    void action()
      .then(refresh)
      .catch((error: unknown) => notifyError(title, error));
  };

  const sendTyped = (stashed: boolean) => {
    const input = typedDraft.trim();
    if (!input) return;
    setTypedDraft("");
    void streamTessRuntimeTurn({
      prepared,
      request: {
        input,
        channel: "typed",
        ...(stashed ? { stashed: true } : {}),
      },
    })
      .then(async (stream) => {
        const iterator = stream.events[Symbol.asyncIterator]();
        while (!(await iterator.next()).done) {
          // Drain the turn stream so its server-side lifecycle completes.
        }
      })
      .then(refresh)
      .catch((error: unknown) => notifyError(gt`Could not send the typed message`, error));
  };

  const previewErase = () => {
    const sessionId = eraseSessionId.trim();
    if (!sessionId) return;
    run(gt`Could not preview erasure`, async () => {
      const response = await eraseTessRuntimeIncident(prepared, {
        sessionId,
        tokens: [],
        phase: { phase: "preview" },
      });
      if (response.phase === "preview") {
        setErasePreview(response);
        setEraseToken(response.token);
      }
    });
  };

  const confirmErase = () => {
    if (!eraseToken) return;
    run(gt`Could not erase the incident`, async () => {
      const response = await eraseTessRuntimeIncident(prepared, {
        tokens: [],
        phase: { phase: "confirm", token: eraseToken },
      });
      if (response.phase === "confirm") {
        setEraseResult(response);
        setErasePreview(null);
        setEraseToken("");
      }
    });
  };

  /**
   * Caps are MB, and the server rejects anything outside its own bounds, so a bad draft is dropped
   * rather than sent: the field falls back to the number that is in force.
   */
  const commitCap = (
    draft: string,
    bounds: { readonly min: number; readonly max: number },
    key: "voiceRamCapMb" | "voiceStorageCapMb",
  ) => {
    const next = Math.round(Number(draft));
    const current = key === "voiceRamCapMb" ? ramCapMb : storageCapMb;
    if (!Number.isFinite(next) || next < bounds.min || next > bounds.max) {
      if (key === "voiceRamCapMb") setRamCapDraft(String(current));
      else setStorageCapDraft(String(current));
      return;
    }
    updateSettings({ tessRuntime: { [key]: next } });
  };

  const limits = (
    <SettingsRow
      title={studio ? gt`Voice storage limits` : gt`Voice memory and disk caps`}
      description={
        studio
          ? gt`Limit the memory and disk space voice models can use. Tess unloads idle models to stay within the memory limit.`
          : gt`How much RAM the local voice models may hold at once, and how much disk the voice tiers may keep between them. Tess unloads idle models past the RAM cap rather than going over it.`
      }
      control={
        <div className="flex flex-wrap items-center gap-2">
          <Input
            className="w-24"
            type="number"
            inputMode="numeric"
            min={256}
            max={8_192}
            step={64}
            aria-label={gt`Voice RAM cap in megabytes`}
            value={ramCapDraft}
            onChange={(event) => setRamCapDraft(event.target.value)}
            onBlur={() => commitCap(ramCapDraft, { min: 256, max: 8_192 }, "voiceRamCapMb")}
          />
          <span className="text-xs text-muted-foreground">{gt`MB of RAM`}</span>
          <Input
            className="w-24"
            type="number"
            inputMode="numeric"
            min={256}
            max={65_536}
            step={64}
            aria-label={gt`Voice disk cap in megabytes`}
            value={storageCapDraft}
            onChange={(event) => setStorageCapDraft(event.target.value)}
            onBlur={() =>
              commitCap(storageCapDraft, { min: 256, max: 65_536 }, "voiceStorageCapMb")
            }
          />
          <span className="text-xs text-muted-foreground">{gt`MB of disk`}</span>
        </div>
      }
    />
  );
  const messages = (
    <>
      <SettingsRow
        title={studio ? gt`Message priority` : gt`Typed or voice first`}
        description={
          studio
            ? gt`Tess handles one request at a time. Saved drafts wait until you send them.`
            : gt`Tess still runs one turn at a time. Stashed typed messages wait behind voice until you send or unstash them.`
        }
        control={
          <Select
            value={priority}
            onValueChange={(value) => {
              if (value === "typed_first" || value === "voice_first") {
                updateSettings({
                  tessRuntime: { turnQueuePriority: value },
                });
              }
            }}
          >
            <SelectTrigger size="sm" aria-label={gt`Turn priority`}>
              <SelectValue>
                {priority === "voice_first" ? gt`Voice first` : gt`Typed first`}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value="typed_first">
                <T>Typed first</T>
              </SelectItem>
              <SelectItem value="voice_first">
                <T>Voice first</T>
              </SelectItem>
            </SelectPopup>
          </Select>
        }
      >
        <SettingsDetails
          label={
            queue?.entries.length
              ? gt`Manage message queue (${{ count: queue.entries.length }})`
              : gt`Message queue`
          }
        >
          <div className="mt-3 flex flex-col gap-2 sm:flex-row">
            <Input
              value={typedDraft}
              onChange={(event) => setTypedDraft(event.target.value)}
              placeholder={gt`Type a message for Tess`}
              aria-label={gt`Typed Tess message`}
            />
            <div className="flex gap-2">
              <Button type="button" size="sm" onClick={() => sendTyped(false)}>
                <T>Send typed</T>
              </Button>
              <Button type="button" size="sm" variant="outline" onClick={() => sendTyped(true)}>
                <T>Stash draft</T>
              </Button>
            </div>
          </div>
          {queue && queue.entries.length > 0 ? (
            <div className="mt-3 space-y-2">
              {queue.entries.map((entry) => (
                <div
                  key={entry.queueId}
                  className="flex flex-wrap items-center gap-2 rounded-md border border-border px-3 py-2 text-sm"
                >
                  <span className="font-medium capitalize">{entry.channel}</span>
                  <span className="min-w-0 flex-1 truncate text-muted-foreground">
                    {entry.inputPreview}
                  </span>
                  {entry.stashed ? (
                    <span className="text-xs text-muted-foreground">
                      <T>stashed</T>
                    </span>
                  ) : null}
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() =>
                      run(gt`Could not update the queue`, () =>
                        actOnTessRuntimeTurnQueue(prepared, {
                          queueId: entry.queueId,
                          action: "send_now",
                        }),
                      )
                    }
                  >
                    <T>Send now</T>
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() =>
                      run(gt`Could not update the queue`, () =>
                        actOnTessRuntimeTurnQueue(prepared, {
                          queueId: entry.queueId,
                          action: entry.stashed ? "unstash" : "stash",
                        }),
                      )
                    }
                  >
                    {entry.stashed ? <T>Unstash</T> : <T>Stash</T>}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() =>
                      run(gt`Could not update the queue`, () =>
                        actOnTessRuntimeTurnQueue(prepared, {
                          queueId: entry.queueId,
                          action: "move_up",
                        }),
                      )
                    }
                  >
                    <T>Up</T>
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() =>
                      run(gt`Could not update the queue`, () =>
                        actOnTessRuntimeTurnQueue(prepared, {
                          queueId: entry.queueId,
                          action: "move_down",
                        }),
                      )
                    }
                  >
                    <T>Down</T>
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="destructive"
                    onClick={() =>
                      run(gt`Could not cancel the queued turn`, () =>
                        actOnTessRuntimeTurnQueue(prepared, {
                          queueId: entry.queueId,
                          action: "cancel",
                        }),
                      )
                    }
                  >
                    <T>Cancel</T>
                  </Button>
                </div>
              ))}
            </div>
          ) : null}
        </SettingsDetails>
      </SettingsRow>

      <SettingsRow
        title={studio ? gt`Mute agent notifications` : gt`Delegated-work notifications`}
        description={
          studio
            ? gt`Quiet updates about completed, failed or blocked work. You can still review them here.`
            : gt`Finished, failed, and blocked background work waits here until Tess can tell you without interrupting.`
        }
        control={
          notifications ? (
            <Switch
              checked={notifications.muted}
              onCheckedChange={(muted) =>
                run(gt`Could not change notification mute`, () =>
                  setTessRuntimeNotificationsMuted(prepared, muted),
                )
              }
              aria-label={gt`Mute Tess notifications`}
            />
          ) : null
        }
      >
        {notifications ? (
          <SettingsDetails
            label={
              notifications.items.length
                ? gt`Review notifications (${{ count: notifications.items.length }})`
                : gt`Notification history`
            }
          >
            <div className="mt-3 space-y-2">
              <div className="flex gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    run(gt`Could not mark notifications read`, () =>
                      markTessRuntimeNotificationsRead(prepared),
                    )
                  }
                >
                  <T>Mark read</T>
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    run(gt`Could not clear notifications`, () =>
                      clearTessRuntimeNotifications(prepared),
                    )
                  }
                >
                  <T>Clear</T>
                </Button>
              </div>
              {notifications.items.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  <T>No waiting notifications.</T>
                </p>
              ) : (
                notifications.items.map((item) => (
                  <div key={item.id} className="rounded-md border border-border px-3 py-2 text-sm">
                    <div className="font-medium capitalize">{item.kind.replaceAll("_", " ")}</div>
                    <div className="text-muted-foreground">{item.summary}</div>
                  </div>
                ))
              )}
            </div>
          </SettingsDetails>
        ) : null}
      </SettingsRow>
    </>
  );
  const history = (
    <>
      <SettingsRow
        title={studio ? gt`Voice history` : gt`Session retention`}
        description={gt`Raw voice sessions compact after twenty-four hours. Pin a session to keep its exact transcript.`}
        control={
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() =>
              run(gt`Could not compact sessions`, () => compactTessRuntimeSessionArchives(prepared))
            }
          >
            <T>Compact now</T>
          </Button>
        }
      >
        <SettingsDetails label={gt`Review archived sessions`}>
          <div className="mt-3 space-y-2">
            {sessions.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                <T>No archived sessions yet.</T>
              </p>
            ) : (
              sessions.slice(0, 8).map((session) => (
                <div
                  key={session.sessionId}
                  className="flex flex-wrap items-center gap-2 rounded-md border border-border px-3 py-2 text-sm"
                >
                  <span className="min-w-0 flex-1 truncate">
                    {session.summary ?? session.sessionId}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {session.messageCount} messages
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() =>
                      run(gt`Could not change session pinning`, () =>
                        pinTessRuntimeSessionArchive(prepared, {
                          sessionId: session.sessionId,
                          pinned: !session.pinnedRaw,
                        }),
                      )
                    }
                  >
                    {session.pinnedRaw ? <T>Unpin</T> : <T>Pin</T>}
                  </Button>
                </div>
              ))
            )}
          </div>
        </SettingsDetails>
      </SettingsRow>

      <SettingsRow
        title={gt`Overheard speech`}
        description={gt`Speech Tess heard but was not meant for her stays quarantined until you choose.`}
      >
        <div className="mt-3 space-y-2">
          {overheard.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              <T>No overheard content is waiting.</T>
            </p>
          ) : (
            overheard.map((item) => (
              <div key={item.id} className="rounded-md border border-border px-3 py-2 text-sm">
                <div className="text-muted-foreground">{item.snippet}</div>
                <div className="mt-2 flex gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={item.status !== "pending"}
                    onClick={() =>
                      run(gt`Could not save overheard content`, () =>
                        actOnTessRuntimeOverheard(prepared, { id: item.id, action: "save" }),
                      )
                    }
                  >
                    <T>Save</T>
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="destructive"
                    disabled={item.status !== "pending"}
                    onClick={() =>
                      run(gt`Could not erase overheard content`, () =>
                        actOnTessRuntimeOverheard(prepared, { id: item.id, action: "erase" }),
                      )
                    }
                  >
                    <T>Erase</T>
                  </Button>
                  <span className="self-center text-xs capitalize text-muted-foreground">
                    {item.status}
                  </span>
                </div>
              </div>
            ))
          )}
        </div>
      </SettingsRow>
    </>
  );
  const erase = (
    <SettingsRow
      title={studio ? gt`Delete an incident` : gt`Erase an incident`}
      description={
        studio
          ? gt`Review the data, then confirm deletion with the token. A record of the deletion remains.`
          : gt`Preview what will disappear, confirm with the token, then keep only a tombstone receipt.`
      }
    >
      <div className="mt-3 space-y-3">
        <div className="flex flex-col gap-2 sm:flex-row">
          <Input
            value={eraseSessionId}
            onChange={(event) => setEraseSessionId(event.target.value)}
            placeholder={gt`Session id to erase`}
            aria-label={gt`Session id to erase`}
          />
          <Button type="button" size="sm" variant="outline" onClick={previewErase}>
            <T>Preview erase</T>
          </Button>
        </div>
        {erasePreview ? (
          <div className="rounded-md border border-border p-3 text-sm">
            <div className="font-medium">
              <T>Preview</T>
            </div>
            {erasePreview.stores.map((store) => (
              <div key={store.storeId} className="text-muted-foreground">
                {store.label}: {store.itemCount} . {store.detail}
              </div>
            ))}
            <div className="mt-2 flex flex-col gap-2 sm:flex-row">
              <Input
                value={eraseToken}
                onChange={(event) => setEraseToken(event.target.value)}
                placeholder={gt`Confirmation token`}
                aria-label={gt`Erase confirmation token`}
              />
              <Button type="button" size="sm" variant="destructive" onClick={confirmErase}>
                <T>Confirm erase</T>
              </Button>
            </div>
          </div>
        ) : null}
        {eraseResult ? (
          <div className="rounded-md border border-border p-3 text-sm">
            <T>Erased. New session:</T> {eraseResult.freshSessionId}
          </div>
        ) : null}
        {tombstones.length > 0 ? (
          <div className="space-y-2">
            <div className="text-sm font-medium">
              <T>Tombstones</T>
            </div>
            {tombstones.map((tombstone) => (
              <div
                key={tombstone.incidentId}
                className="rounded-md border border-border px-3 py-2 text-xs text-muted-foreground"
              >
                {tombstone.incidentId} . {tombstone.erasedAt} . {tombstone.stores.join(", ")}
              </div>
            ))}
          </div>
        ) : null}
      </div>
    </SettingsRow>
  );
  if (!studio) {
    return (
      <SettingsSection title={gt`Tess privacy and queues`}>
        {limits}
        {messages}
        {history}
        {erase}
      </SettingsSection>
    );
  }
  return (
    <>
      <SettingsSection title={gt`Privacy and retention`}>
        {history}
        <SettingsDetails label={gt`Delete an incident`}>{erase}</SettingsDetails>
      </SettingsSection>
      <SettingsSection title={gt`Interruptions`}>{messages}</SettingsSection>
      <SettingsSection title={gt`On this machine`}>{limits}</SettingsSection>
    </>
  );
}
