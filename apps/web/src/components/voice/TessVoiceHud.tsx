import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { T, useGT, Var } from "gt-react";
import {
  ChevronDownIcon,
  ChevronUpIcon,
  EarIcon,
  ExternalLinkIcon,
  MicIcon,
  MicOffIcon,
  PictureInPicture2Icon,
  PinIcon,
  SquareIcon,
  Volume2Icon,
  VolumeXIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";

import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";
import { useStableCallback } from "../../hooks/useStableCallback";
import { cn } from "../../lib/utils";
import { useTessVoiceCoordinator } from "../../speech/useTessVoiceCoordinator";
import { VoiceWaveform } from "../chat/VoiceInputPill";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { PortalContainerProvider } from "../ui/portal-container";
import { TessModelPicker } from "./TessModelPicker";
import { canPopOutTess, openTessPopout } from "./tessPopoutWindow";

function formatMb(bytes: number): string {
  return `${Math.round(bytes / 1024 / 1024)} MB`;
}

/** Floating Voice Coordinator HUD for Tess with mute, talk, barge-in, and pinned thread controls. */
export function TessVoiceHud({ hidden = false }: { readonly hidden?: boolean }) {
  const gt = useGT();
  const settings = useClientSettings();
  const [expanded, setExpanded] = useState(false);
  const [popout, setPopout] = useState<Window | null>(null);
  const tess = useTessVoiceCoordinator();

  const popOut = useStableCallback(async () => {
    const opened = await openTessPopout({
      title: gt("Tess"),
      onClose: () => setPopout(null),
    });
    if (opened) setPopout(opened);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the pop-out window is an external resource this component owns
  useEffect(() => {
    if (!popout) return;
    return () => popout.close();
  }, [popout]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers Mod+Shift+V global toggle shortcut for the Tess Voice HUD
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.repeat) return;
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.code === "KeyV") {
        event.preventDefault();
        void updateClientSettings({ tessVoiceHudEnabled: !settings.tessVoiceHudEnabled });
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [settings.tessVoiceHudEnabled]);

  const visible =
    popout !== null ||
    (!hidden &&
      (settings.tessVoiceHudEnabled ||
        settings.tessWakeWordEnabled ||
        tess.state.phase === "listening" ||
        tess.state.phase === "speaking"));

  if (!visible) return null;

  const phase = tess.state.phase;
  const micLive = phase === "standby" || phase === "listening";
  const statusLabel =
    phase === "listening"
      ? gt("Listening…")
      : phase === "thinking"
        ? gt("Tess is thinking…")
        : phase === "speaking"
          ? gt("Speaking…")
          : phase === "muted"
            ? gt("Mic muted")
            : phase === "standby"
              ? gt("Listening for “Tess”")
              : gt("Tess Voice");

  const statusDotClass =
    phase === "listening"
      ? "bg-destructive"
      : phase === "speaking"
        ? "bg-primary"
        : phase === "thinking"
          ? "bg-warning"
          : phase === "standby"
            ? "bg-success"
            : "bg-muted-foreground/50";

  const activeThreads = tess.threadShells.filter((shell) => shell.archivedAt == null).slice(0, 8);

  const panelBody = (
    <>
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span aria-hidden className={cn("size-2 shrink-0 rounded-full", statusDotClass)} />
          <span className="truncate text-xs font-medium">{statusLabel}</span>
        </div>
        <div className="flex items-center gap-1">
          {tess.ttsStatus?.supported ? (
            <Badge variant="outline">
              {formatMb(tess.ttsStatus.memory.totalRssBytes)} /{" "}
              {formatMb(tess.ttsStatus.memory.budgetBytes)}
            </Badge>
          ) : null}
          {popout ? (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              aria-label={gt("Dock Tess back into the app")}
              onClick={() => popout.close()}
            >
              <PictureInPicture2Icon />
              <T>Dock</T>
            </Button>
          ) : (
            <>
              {canPopOutTess() ? (
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  aria-label={gt("Pop Tess out into a floating window")}
                  onClick={() => void popOut()}
                >
                  <PictureInPicture2Icon />
                </Button>
              ) : null}
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label={gt("Collapse Tess Voice panel")}
                onClick={() => setExpanded(false)}
              >
                <ChevronDownIcon />
              </Button>
            </>
          )}
        </div>
      </div>

      {tess.state.error ? (
        <div className="mt-2 flex items-start justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/8 px-2.5 py-1.5 text-xs text-destructive">
          <span className="min-w-0 flex-1">{tess.state.error}</span>
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label={gt("Dismiss voice error")}
            onClick={tess.clearError}
          >
            <XIcon />
          </Button>
        </div>
      ) : null}

      {phase === "listening" ? (
        <div className="mt-2.5 flex items-center gap-2 rounded-lg border border-border/60 bg-muted/40 px-2.5 py-2">
          <VoiceWaveform level={tess.level} />
          <Button type="button" size="xs" variant="outline" onClick={tess.stopCommandCapture}>
            <T>Send</T>
          </Button>
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label={gt("Cancel listening")}
            onClick={tess.cancelCommandCapture}
          >
            <XIcon />
          </Button>
        </div>
      ) : null}

      {phase === "speaking" && tess.state.lastSpokenSnippet ? (
        <div className="mt-2.5 rounded-lg border border-border/60 bg-muted/35 px-2.5 py-2">
          <p className="line-clamp-3 text-xs leading-relaxed text-foreground/90">
            {tess.state.lastSpokenSnippet}
          </p>
          <div className="mt-2 flex items-center gap-1.5">
            <Button type="button" size="xs" variant="outline" onClick={tess.stopSpeaking}>
              <VolumeXIcon />
              <T>Stop speaking</T>
            </Button>
            <Button
              type="button"
              size="xs"
              variant="secondary"
              onClick={() => void tess.startCommandCapture()}
            >
              <MicIcon />
              <T>Interrupt</T>
            </Button>
          </div>
        </div>
      ) : tess.state.lastCommand ? (
        <p className="mt-2 truncate text-xs text-muted-foreground">
          <T>
            Last: “<Var>{tess.state.lastCommand}</Var>”
          </T>
        </p>
      ) : null}

      {tess.coordinatorShell || tess.bootstrapTarget ? (
        <div className="mt-2.5 flex items-center justify-between gap-2">
          <span className="shrink-0 text-xs text-muted-foreground">
            <T>Model</T>
          </span>
          <TessModelPicker
            target={
              tess.coordinatorShell
                ? { kind: "thread", shell: tess.coordinatorShell }
                : {
                    kind: "new",
                    environmentId: tess.bootstrapTarget!.environmentId,
                    projectId: tess.bootstrapTarget!.project.id,
                    projectDefault: tess.bootstrapTarget!.project.defaultModelSelection,
                  }
            }
          />
        </div>
      ) : null}

      <div className="mt-3 flex items-center justify-between gap-2 border-t border-border/60 pt-2.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <PinIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          {tess.coordinatorShell ? (
            <span className="truncate text-xs font-medium">{tess.coordinatorShell.title}</span>
          ) : (
            <span className="truncate text-xs text-muted-foreground">
              <T>No Tess thread yet</T>
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {tess.coordinatorShell ? (
            <Button type="button" size="xs" variant="ghost" onClick={tess.openTessThread}>
              <ExternalLinkIcon />
              <T>Open</T>
            </Button>
          ) : (
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() => void tess.createPinnedTessThread()}
            >
              <T>Create Tess</T>
            </Button>
          )}
          {activeThreads.length > 0 ? (
            <Menu>
              <MenuTrigger render={<Button type="button" size="xs" variant="ghost" />}>
                <T>Switch</T>
              </MenuTrigger>
              <MenuPopup align="end">
                {activeThreads.map((shell) => (
                  <MenuItem
                    key={`${shell.environmentId}:${shell.id}`}
                    onClick={() =>
                      tess.selectCoordinatorThread(scopeThreadRef(shell.environmentId, shell.id))
                    }
                  >
                    <span className="max-w-52 truncate">{shell.title}</span>
                  </MenuItem>
                ))}
              </MenuPopup>
            </Menu>
          ) : null}
        </div>
      </div>
    </>
  );

  const controlBar = (
    <>
      <span aria-hidden className={cn("ms-2 size-2 shrink-0 rounded-full", statusDotClass)} />
      <span className="max-w-36 truncate px-1 text-xs font-medium">{statusLabel}</span>

      {phase === "listening" ? (
        <SharedTooltipTrigger
          render={
            <Button
              type="button"
              size="icon-xs"
              variant="destructive"
              aria-label={gt("Stop listening and send")}
              onClick={tess.stopCommandCapture}
            >
              <SquareIcon />
            </Button>
          }
          label={gt("Stop listening and send")}
        />
      ) : phase === "speaking" ? (
        <SharedTooltipTrigger
          render={
            <Button
              type="button"
              size="icon-xs"
              variant="secondary"
              aria-label={gt("Stop Tess speaking")}
              onClick={tess.stopSpeaking}
            >
              <Volume2Icon />
            </Button>
          }
          label={gt("Stop Tess speaking")}
        />
      ) : (
        <SharedTooltipTrigger
          render={
            <Button
              type="button"
              size="icon-xs"
              variant="outline"
              aria-label={gt("Talk to Tess")}
              onClick={() => void tess.startCommandCapture()}
            >
              <MicIcon />
            </Button>
          }
          label={gt("Talk to Tess")}
        />
      )}

      <SharedTooltipTrigger
        render={
          <Button
            type="button"
            size="icon-xs"
            variant={settings.tessWakeWordEnabled && !tess.state.muted ? "secondary" : "ghost"}
            aria-label={
              settings.tessWakeWordEnabled
                ? gt("Disable “Tess” wake word")
                : gt("Enable “Tess” wake word")
            }
            onClick={tess.toggleWakeWord}
          >
            <EarIcon />
          </Button>
        }
        label={
          settings.tessWakeWordEnabled
            ? gt("Disable “Tess” wake word")
            : gt("Enable “Tess” wake word")
        }
      />

      <SharedTooltipTrigger
        render={
          <Button
            type="button"
            size="icon-xs"
            variant={tess.state.muted ? "destructive" : "ghost"}
            aria-label={
              tess.state.muted ? gt("Unmute Tess microphone") : gt("Privacy mute microphone")
            }
            onClick={tess.toggleMute}
          >
            {tess.state.muted || !micLive ? <MicOffIcon /> : <MicIcon />}
          </Button>
        }
        label={tess.state.muted ? gt("Unmute Tess microphone") : gt("Privacy mute microphone")}
      />

      {popout ? null : (
        <SharedTooltipTrigger
          render={
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label={expanded ? gt("Collapse Tess Voice") : gt("Expand Tess Voice")}
              onClick={() => setExpanded((current) => !current)}
            >
              {expanded ? <ChevronDownIcon /> : <ChevronUpIcon />}
            </Button>
          }
          label={expanded ? gt("Collapse Tess Voice") : gt("Expand Tess Voice")}
        />
      )}
    </>
  );

  if (popout) {
    return createPortal(
      <PortalContainerProvider container={popout.document.body}>
        <div
          data-slot="tess-voice-popout"
          className="flex h-dvh flex-col gap-2 overflow-y-auto bg-popover p-3 text-foreground"
        >
          <div className="min-h-0 flex-1">{panelBody}</div>
          <div className="flex items-center gap-1 rounded-full border border-border/80 p-1">
            {controlBar}
          </div>
        </div>
      </PortalContainerProvider>,
      popout.document.body,
    );
  }

  return (
    <div
      data-slot="tess-voice-hud"
      className="pointer-events-none fixed right-4 bottom-4 z-90 flex max-w-[22rem] flex-col items-end gap-2 [-webkit-app-region:no-drag]"
    >
      {expanded ? (
        <div className="pointer-events-auto w-80 rounded-xl border border-border/80 bg-popover/95 p-3 shadow-xl backdrop-blur-md">
          {panelBody}
        </div>
      ) : null}
      <div className="pointer-events-auto flex items-center gap-1 rounded-full border border-border/80 bg-popover/95 p-1 shadow-lg backdrop-blur-md">
        {controlBar}
      </div>
    </div>
  );
}
