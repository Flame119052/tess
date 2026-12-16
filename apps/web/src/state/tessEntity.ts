import {
  getTessEntityStatus,
  resolveTessEntityFollowUrl,
  streamTessEntityEvents,
} from "@t3tools/client-runtime/tess-runtime";
import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import type { TessEntityHost, TessEntityStatus } from "@t3tools/contracts";
import { tessOwnerSettingsMigrationPatch } from "@t3tools/shared/serverSettings";
import * as Option from "effect/Option";
import { useEffect, useState } from "react";

import { useClientSettings, useClientSettingsHydrated } from "../hooks/useSettings";
import { useEnvironment, usePrimaryEnvironmentId } from "./environments";
import { usePreparedConnection } from "./session";
import { serverEnvironment } from "./server";
import { useAtomCommand } from "./use-atom-command";

const attemptedOwnerSettingsMigration = new Set<string>();

/**
 * The one host picker for Tess surfaces. The primary connection watches ownership and remains the
 * connection Tess UI uses; when that machine is a standby its server forwards Tess-owned work to
 * the active host over the server-to-server peer link. Browsers never open a second connection.
 */
export function useTessEntityHost() {
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const primaryPrepared = Option.getOrNull(usePreparedConnection(primaryEnvironmentId));
  const [observed, setObserved] = useState<{
    readonly prepared: PreparedConnection;
    readonly status: TessEntityStatus;
  } | null>(null);
  const status = observed?.prepared === primaryPrepared ? observed.status : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- owns the live entity event stream and a slow recovery read while the app is open
  useEffect(() => {
    if (primaryPrepared === null) return;
    let cancelled = false;
    let streamConnected = false;
    const controller = new AbortController();
    const readStatus = () =>
      getTessEntityStatus(primaryPrepared)
        .then((next) => {
          if (!cancelled) setObserved({ prepared: primaryPrepared, status: next });
        })
        .catch(() => undefined);
    void readStatus();
    void streamTessEntityEvents({ prepared: primaryPrepared, signal: controller.signal })
      .then(async (stream) => {
        if (cancelled) {
          stream.abort();
          return;
        }
        streamConnected = true;
        const events = stream.events[Symbol.asyncIterator]();
        for (;;) {
          if (cancelled) break;
          const next = await events.next();
          if (next.done) break;
          const event = next.value;
          if (event.type === "status_changed") {
            setObserved({ prepared: primaryPrepared, status: event.status });
          } else if (event.type === "migration" || event.type === "follow") {
            void readStatus();
          }
        }
        streamConnected = false;
      })
      .catch(() => {
        streamConnected = false;
      });
    const recovery = window.setInterval(() => {
      if (streamConnected || (typeof document !== "undefined" && document.hidden)) return;
      void readStatus();
    }, 10_000);
    const onVisibilityChange = () => {
      if (typeof document !== "undefined" && !document.hidden && !streamConnected) {
        void readStatus();
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      cancelled = true;
      controller.abort();
      window.clearInterval(recovery);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [primaryPrepared]);

  const followUrl =
    status === null
      ? null
      : resolveTessEntityFollowUrl(status.follow, primaryPrepared?.httpBaseUrl);
  const followHost =
    followUrl === null
      ? null
      : (status?.hosts.find((host) =>
          host.urls.some((url) => {
            try {
              return new URL(url).origin === followUrl;
            } catch {
              return false;
            }
          }),
        ) ?? null);
  const activeHost: TessEntityHost | null =
    status?.hosts.find((host) => host.hostId === status.activeHostId) ?? followHost;
  const environmentId = primaryEnvironmentId;
  const environment = useEnvironment(environmentId);
  const prepared = primaryPrepared;
  const clientSettings = useClientSettings();
  const clientSettingsHydrated = useClientSettingsHydrated();
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "Tess settings migration",
    reportFailure: false,
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- converges legacy browser-stored Tess preferences onto her active host once per connection
  useEffect(() => {
    const settings = environment?.serverConfig?.settings;
    if (
      !clientSettingsHydrated ||
      environmentId === null ||
      prepared === null ||
      settings === undefined ||
      attemptedOwnerSettingsMigration.has(environmentId)
    ) {
      return;
    }
    const patch = tessOwnerSettingsMigrationPatch(settings, clientSettings);
    if (patch === null) return;
    attemptedOwnerSettingsMigration.add(environmentId);
    void updateSettings({ environmentId, input: { patch } }).then((result) => {
      if (result._tag !== "Success") attemptedOwnerSettingsMigration.delete(environmentId);
    });
  }, [
    clientSettings,
    clientSettingsHydrated,
    environment,
    environmentId,
    prepared,
    updateSettings,
  ]);

  return {
    status,
    activeHost,
    followUrl,
    environmentId,
    environment,
    prepared,
    followsRemoteHost:
      activeHost?.environmentId != null && activeHost.environmentId !== primaryEnvironmentId,
  };
}
