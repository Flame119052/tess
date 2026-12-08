import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { useLocation } from "@tanstack/react-router";
import { msg } from "gt-react";
import { useEffect, useState } from "react";

import { isElectron } from "../../env";
import { useClientSettings } from "../../hooks/useSettings";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { useEnvironmentQuery } from "../../state/query";
import { computerUseEnvironment } from "../../state/computerUse";
import { screenControlEnvironment } from "../../state/screenControl";
import { m } from "../../i18n/messages";
import { usePresenceState } from "../tess/presence";
import { useTessExcalidrawBoard } from "../tess/TessExcalidrawBoard";
import { useTessVoice } from "../tess/TessVoiceStrip";

const screenActionLabel = (action: string) => {
  switch (action) {
    case "click":
      return m(msg("Clicking"));
    case "type":
      return m(msg("Typing"));
    case "key":
      return m(msg("Pressing keys"));
    case "scroll":
      return m(msg("Scrolling"));
    case "capture":
      return m(msg("Looking at the screen"));
    case "windows":
      return m(msg("Checking windows"));
    case "axTree":
      return m(msg("Reading the app structure"));
    case "activate":
      return m(msg("Opening the app"));
    default:
      return null;
  }
};

export function DesktopPresenceCoordinator() {
  const tess = useTessVoice();
  const environmentId = useAtomValue(primaryEnvironmentIdAtom);
  const statusAtom =
    environmentId === null ? null : screenControlEnvironment.status({ environmentId, input: {} });
  const status = useEnvironmentQuery(statusAtom);
  const session = status.data;
  const realtimeActive = session?.state === "active";
  const eventsAtom =
    environmentId === null || !realtimeActive
      ? null
      : screenControlEnvironment.events({ environmentId, input: {} });
  const latestEvent = useEnvironmentQuery(eventsAtom).data;
  const presence = usePresenceState();
  const { state: board } = useTessExcalidrawBoard();
  const onboardingCompletedAt = useClientSettings((settings) => settings.onboardingCompletedAt);
  const pathname = useLocation({ select: (location) => location.pathname });
  const realScreenActive = realtimeActive === true;
  const voiceState = tess?.state.phase ?? "off";
  const muted = tess?.state.muted ?? false;
  const boardActive = board?.active === true && board.revision > 0;
  const screenGoal = session?.audit.find((entry) => entry.action === "start")?.detail ?? null;
  const latestScreenAction = session?.audit.findLast((entry) => entry.action !== "start");
  const eventAction =
    latestEvent?.type === "activity"
      ? {
          action: latestEvent.action,
          at: latestEvent.at,
          ...(latestEvent.x === undefined ? {} : { x: latestEvent.x }),
          ...(latestEvent.y === undefined ? {} : { y: latestEvent.y }),
        }
      : null;
  const auditAction = latestScreenAction
    ? {
        action: latestScreenAction.action,
        at: latestScreenAction.at,
        ...(latestScreenAction.x === undefined ? {} : { x: latestScreenAction.x }),
        ...(latestScreenAction.y === undefined ? {} : { y: latestScreenAction.y }),
      }
    : null;
  const screenAction =
    eventAction !== null &&
    (auditAction === null || Date.parse(eventAction.at) >= Date.parse(auditAction.at))
      ? eventAction
      : auditAction;
  const screenNow = screenAction ? screenActionLabel(screenAction.action) : null;
  const onboardingActive = onboardingCompletedAt === null;
  const introActive = pathname === "/intro";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes current renderer presence to the native overlay windows
  useEffect(() => {
    if (!isElectron) return;
    void window.desktopBridge?.setPresenceState?.({
      realScreenActive,
      onboardingActive,
      introActive,
      voiceState,
      muted,
      needsYou: presence.needs > 0,
      boardActive,
      screenTask: screenGoal,
      screenNow,
      screenAction,
    });
  }, [
    boardActive,
    introActive,
    muted,
    onboardingActive,
    presence.needs,
    realScreenActive,
    screenAction,
    screenGoal,
    screenNow,
    voiceState,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to native overlay actions while the main renderer is mounted
  useEffect(() => {
    if (!isElectron) return;
    return window.desktopBridge?.onPresenceAction?.((action) => {
      if (action === "toggle-mute") {
        tess?.toggleMute();
      } else if (action === "stop-all" && environmentId !== null) {
        void runAtomCommand(appAtomRegistry, computerUseEnvironment.stopAll, {
          environmentId,
          input: { reason: "emergency stop" },
        }).finally(status.refresh);
      }
    });
  }, [environmentId, status, tess]);
  return null;
}

const PREVIEW_GLOW_EVENT = "tess:preview-screen-control-glow";

export function previewScreenControlGlow() {
  if (isElectron && window.desktopBridge?.previewPresenceGlow) {
    void window.desktopBridge.previewPresenceGlow();
    return;
  }
  window.dispatchEvent(new Event(PREVIEW_GLOW_EVENT));
}

export function WebScreenControlGlow() {
  const enabled = useClientSettings((settings) => settings.tessScreenControlGlowEnabled);
  const environmentId = useAtomValue(primaryEnvironmentIdAtom);
  const statusAtom =
    environmentId === null ? null : screenControlEnvironment.status({ environmentId, input: {} });
  const status = useEnvironmentQuery(statusAtom);
  const [previewing, setPreviewing] = useState(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens for the settings preview event and owns its three-second timer
  useEffect(() => {
    const listen = () => {
      setPreviewing(true);
      window.setTimeout(() => setPreviewing(false), 3_000);
    };
    window.addEventListener(PREVIEW_GLOW_EVENT, listen);
    return () => window.removeEventListener(PREVIEW_GLOW_EVENT, listen);
  }, []);
  if (isElectron || !enabled) return null;
  if (!previewing && status.data?.state !== "active") return null;
  return (
    <div aria-hidden="true" className="pointer-events-none fixed inset-0 z-[80]">
      <div
        className="absolute inset-0 opacity-45"
        style={{
          background:
            "linear-gradient(90deg, rgba(245,158,11,.7), rgba(45,212,191,.56), rgba(245,158,11,.7))",
          mask: "linear-gradient(#000,#000) content-box, linear-gradient(#000,#000)",
          maskComposite: "exclude",
          WebkitMask: "linear-gradient(#000,#000) content-box, linear-gradient(#000,#000)",
          WebkitMaskComposite: "xor",
          padding: 7,
          filter: "blur(4px)",
        }}
      />
      <div
        className="absolute inset-[3px] rounded-xl"
        style={{
          boxShadow: "inset 0 0 20px rgba(245,158,11,.18), inset 0 0 34px rgba(45,212,191,.12)",
        }}
      />
    </div>
  );
}
