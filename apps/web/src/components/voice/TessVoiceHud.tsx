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
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { useStableCallback } from "../../hooks/useStableCallback";
import { observeResize } from "../../lib/observeResize";
import { cn } from "../../lib/utils";
import { tessVoiceBarMode, tessVoiceTogglePatch } from "../../speech/tessVoiceState";
import { useTessVoiceCoordinator } from "../../speech/useTessVoiceCoordinator";
import { VoiceWaveform } from "../chat/VoiceInputPill";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { PortalContainerContext } from "../ui/portal-container";
import { TessModelPicker } from "./TessModelPicker";
import { canPopOutTess, openTessPopout } from "./tessPopoutWindow";

function formatMb(bytes: number): string {
  return `${Math.round(bytes / 1024 / 1024)} MB`;
}

export function tessVoiceHudBottomOffset(input: {
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly hudWidth: number;
  readonly hudHeight: number;
  readonly composer: {
    readonly left: number;
    readonly right: number;
    readonly top: number;
    readonly bottom: number;
  } | null;
  readonly margin?: number;
  readonly gap?: number;
}): number {
  const margin = input.margin ?? 16;
  const gap = input.gap ?? 12;
  let bottom = margin;
  const { composer, hudWidth, hudHeight } = input;
  if (composer === null || hudWidth <= 0 || hudHeight <= 0) return bottom;
  const hudLeft = input.viewportWidth - margin - hudWidth;
  const hudRight = input.viewportWidth - margin;
  const hudTop = input.viewportHeight - margin - hudHeight;
  const hudBottom = input.viewportHeight - margin;
  const overlapsComposer =
    hudLeft < composer.right &&
    hudRight > composer.left &&
    hudTop < composer.bottom &&
    hudBottom > composer.top;
  if (!overlapsComposer) return bottom;
  const aboveComposer = input.viewportHeight - composer.top + gap;
  const maxBottom = Math.max(margin, input.viewportHeight - hudHeight - margin);
  bottom = Math.min(Math.max(margin, aboveComposer), maxBottom);
  return bottom;
}

/** Floating Voice Coordinator HUD for Tess with mute, talk, barge-in, and pinned thread controls. */
export function TessVoiceHud({ hidden = false }: { readonly hidden?: boolean }) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const [popout, setPopout] = useState<Window | null>(null);
  const tess = useTessVoiceCoordinator();
  const settings = tess.settings;
  const phase = tess.state.phase;
  const barMode = tessVoiceBarMode(phase, settings.tessVoiceHudEnabled);
  const barModeRef = useRef(barMode);
  const mountedRef = useRef(true);
  const hudRef = useRef<HTMLDivElement | null>(null);
  const [bottomOffset, setBottomOffset] = useState(16);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors barMode into a ref so an async pop-out check reads the latest state
  useLayoutEffect(() => {
    barModeRef.current = barMode;
  }, [barMode]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks mount lifetime so an async pop-out opened during unmount is closed immediately
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const popOut = useStableCallback(async () => {
    const opened = await openTessPopout({
      title: gt`Tess`,
      onClose: () => setPopout(null),
    });
    if (!opened) return;
    if (!mountedRef.current || barModeRef.current === "hidden") {
      opened.close();
      return;
    }
    setPopout(opened);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the pop-out window is an external resource this component owns
  useEffect(() => {
    if (!popout) return;
    return () => popout.close();
  }, [popout]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- external settings changes must also close the floating window
  useEffect(() => {
    if (popout && barMode === "hidden") popout.close();
  }, [barMode, popout]);

  const setBarVisible = useStableCallback((show: boolean) => {
    if (!show) {
      setExpanded(false);
      // Hiding dismisses an in-flight manual capture; it never mutes the microphone
      // or disables the wake word, which stay exactly as the user left them.
      if (tess.state.phase === "listening") tess.cancelCommandCapture();
      if (popout) {
        popout.close();
        setPopout(null);
      }
    }
    void tess.updateTessSettings(
      tessVoiceTogglePatch(settings.tessEnvironmentOverrides, "tessVoiceHudEnabled", show),
    );
  });

  const cancelListening = useStableCallback(() => tess.cancelCommandCapture());
  const cancelPending = useStableCallback(() => tess.cancelPendingConfirmation());
  const stopSpeaking = useStableCallback(() => tess.stopSpeaking());
  const hasPendingConfirmation = tess.state.pendingConfirmation !== null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers Mod+Shift+V global toggle shortcut for the Tess Voice HUD
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.repeat) return;
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.code === "KeyV") {
        event.preventDefault();
        setBarVisible(!settings.tessVoiceHudEnabled);
        return;
      }
      // Escape belongs to an open modal first; elsewhere it stops voice work in
      // priority order: pending confirmation, then listening, then speaking.
      if (event.key === "Escape" && !(hidden && !popout)) {
        if (hasPendingConfirmation) cancelPending();
        else if (phase === "listening") cancelListening();
        else if (phase === "speaking") stopSpeaking();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    popout?.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      popout?.removeEventListener("keydown", onKeyDown);
    };
  }, [
    settings.tessVoiceHudEnabled,
    setBarVisible,
    popout,
    phase,
    hidden,
    hasPendingConfirmation,
    cancelListening,
    cancelPending,
    stopSpeaking,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the chat composer so the floating bar stays clear of its controls
  useEffect(() => {
    if (popout || hidden || barMode === "hidden") return;
    let frame = 0;
    let observedStack: HTMLElement | null = null;
    let stopObserving: (() => void) | undefined;

    function measure() {
      frame = 0;
      const hud = hudRef.current;
      if (!hud) return;
      const stack = document.querySelector<HTMLElement>('[data-chat-composer-stack="true"]');
      if (stack !== observedStack) {
        stopObserving?.();
        observedStack = stack;
        stopObserving = observeResize(stack ? [hud, stack] : hud, schedule);
      }
      const bottom = tessVoiceHudBottomOffset({
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        hudWidth: hud.offsetWidth,
        hudHeight: hud.offsetHeight,
        composer: stack?.getBoundingClientRect() ?? null,
      });
      setBottomOffset((current) => (current === bottom ? current : bottom));
    }

    function schedule() {
      if (frame !== 0) return;
      frame = window.requestAnimationFrame(measure);
    }

    const mutations = new MutationObserver(() => {
      if (observedStack?.isConnected) return;
      schedule();
    });
    mutations.observe(document.body, { childList: true, subtree: true });
    window.addEventListener("resize", schedule);
    schedule();

    return () => {
      mutations.disconnect();
      window.removeEventListener("resize", schedule);
      if (frame !== 0) window.cancelAnimationFrame(frame);
      stopObserving?.();
    };
  }, [barMode, hidden, popout]);

  // A dismissed bar stays dismissed, but pending approvals, microphone loss, and
  // live capture are never invisible: they get a compact pill with one control
  // (Cancel / Retry / Stop), including while a modal covers the main window.
  const showCompactPill =
    !popout &&
    (barMode === "hidden" || hidden) &&
    (tess.state.pendingConfirmation !== null ||
      tess.state.micBlocked ||
      tess.state.wakeMicBlocked ||
      phase === "listening");
  if (showCompactPill) {
    return (
      <div
        data-slot="tess-voice-compact-pill"
        className="fixed right-4 bottom-4 z-90 flex max-w-[min(22rem,calc(100vw-2rem))] items-center gap-1.5 rounded-full border border-border/80 bg-popover/95 py-1 pr-1 pl-3 shadow-lg backdrop-blur-md [-webkit-app-region:no-drag]"
      >
        {tess.state.pendingConfirmation ? (
          <>
            <span className="max-w-44 truncate text-xs">{tess.state.pendingConfirmation}</span>
            <Button
              type="button"
              size="xs"
              variant="destructive"
              onClick={tess.cancelPendingConfirmation}
            >
              <T>Cancel</T>
            </Button>
          </>
        ) : tess.state.micBlocked || tess.state.wakeMicBlocked ? (
          <>
            <MicOffIcon aria-hidden className="size-3.5 shrink-0 text-destructive" />
            <span className="truncate text-xs text-destructive">
              {tess.state.error ?? gt`Microphone unavailable`}
            </span>
            <Button type="button" size="xs" variant="outline" onClick={tess.retryWakeWord}>
              <T>Retry microphone</T>
            </Button>
          </>
        ) : (
          <>
            <MicIcon aria-hidden className="size-3.5 shrink-0 text-destructive" />
            <span className="truncate text-xs font-medium">
              {tess.state.partialCommand || gt`Listening…`}
            </span>
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label={gt`Stop listening`}
              onClick={tess.cancelCommandCapture}
            >
              <SquareIcon />
            </Button>
          </>
        )}
      </div>
    );
  }

  if (barMode === "hidden" || (!popout && hidden)) return null;

  const wakeUnavailable =
    tess.state.wakeMicBlocked && phase !== "listening" && phase !== "speaking";
  const micUnavailable = tess.state.micBlocked || wakeUnavailable;
  const micLive =
    (phase === "listening" && !tess.state.micBlocked) ||
    (phase === "standby" && !micUnavailable);
  const statusLabel = micUnavailable
    ? gt`Microphone unavailable`
    : phase === "listening"
      ? gt`Listening…`
      : phase === "thinking"
        ? gt`Tess is thinking…`
        : phase === "speaking"
          ? gt`Speaking…`
          : phase === "muted"
            ? gt`Mic muted`
            : phase === "standby"
              ? gt`Listening for “Tess”`
              : gt`Tess Voice`;

  const statusDotClass = micUnavailable
    ? "bg-destructive"
    : phase === "listening"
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
              aria-label={gt`Dock Tess back into the app`}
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
                  aria-label={gt`Pop Tess out into a floating window`}
                  onClick={() => void popOut()}
                >
                  <PictureInPicture2Icon />
                </Button>
              ) : null}
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label={gt`Collapse Tess Voice panel`}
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
          {tess.state.micBlocked || tess.state.wakeMicBlocked ? (
            <Button type="button" size="xs" variant="outline" onClick={tess.retryWakeWord}>
              <T>Retry microphone</T>
            </Button>
          ) : null}
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Dismiss voice error`}
            onClick={tess.clearError}
          >
            <XIcon />
          </Button>
        </div>
      ) : null}

      {tess.state.pendingConfirmation ? (
        <div className="mt-2 rounded-md border border-warning/40 bg-warning/10 px-2.5 py-1.5 text-xs">
          <p className="line-clamp-2">{tess.state.pendingConfirmation}</p>
          <div className="mt-1.5 flex items-center gap-1.5">
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={tess.cancelPendingConfirmation}
            >
              <T>Cancel</T>
            </Button>
            <span className="text-muted-foreground">
              <T>or say “yes” or “no”</T>
            </span>
          </div>
        </div>
      ) : null}

      {phase === "listening" ? (
        <div className="mt-2.5 flex items-center gap-2 rounded-lg border border-border/60 bg-muted/40 px-2.5 py-2">
          <VoiceWaveform level={tess.level} />
          {tess.state.partialCommand ? (
            <span className="min-w-0 flex-1 truncate text-xs text-foreground/80">
              {tess.state.partialCommand}
            </span>
          ) : null}
          <Button type="button" size="xs" variant="outline" onClick={tess.stopCommandCapture}>
            <T>Send</T>
          </Button>
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Cancel listening`}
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
              aria-label={gt`Stop listening and send`}
              onClick={tess.stopCommandCapture}
            >
              <SquareIcon />
            </Button>
          }
          label={gt`Stop listening and send`}
        />
      ) : phase === "speaking" ? (
        <SharedTooltipTrigger
          render={
            <Button
              type="button"
              size="icon-xs"
              variant="secondary"
              aria-label={gt`Stop Tess speaking`}
              onClick={tess.stopSpeaking}
            >
              <Volume2Icon />
            </Button>
          }
          label={gt`Stop Tess speaking`}
        />
      ) : (
        <SharedTooltipTrigger
          render={
            <Button
              type="button"
              size="icon-xs"
              variant="outline"
              aria-label={gt`Talk to Tess`}
              onClick={() => void tess.startCommandCapture()}
            >
              <MicIcon />
            </Button>
          }
          label={gt`Talk to Tess`}
        />
      )}

      <SharedTooltipTrigger
        render={
          <Button
            type="button"
            size="icon-xs"
            variant={
              settings.tessWakeWordEnabled && !tess.state.muted && !tess.state.wakeMicBlocked
                ? "secondary"
                : "ghost"
            }
            aria-label={
              settings.tessWakeWordEnabled
                ? gt`Disable “Tess” wake word`
                : gt`Enable “Tess” wake word`
            }
            onClick={tess.toggleWakeWord}
          >
            <EarIcon />
          </Button>
        }
        label={
          settings.tessWakeWordEnabled ? gt`Disable “Tess” wake word` : gt`Enable “Tess” wake word`
        }
      />

      <SharedTooltipTrigger
        render={
          <Button
            type="button"
            size="icon-xs"
            variant={tess.state.muted ? "destructive" : "ghost"}
            aria-label={tess.state.muted ? gt`Unmute Tess microphone` : gt`Privacy mute microphone`}
            onClick={tess.toggleMute}
          >
            {tess.state.muted || !micLive ? <MicOffIcon /> : <MicIcon />}
          </Button>
        }
        label={tess.state.muted ? gt`Unmute Tess microphone` : gt`Privacy mute microphone`}
      />

      {popout ? null : (
        <SharedTooltipTrigger
          render={
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label={expanded ? gt`Collapse Tess Voice` : gt`Expand Tess Voice`}
              onClick={() => setExpanded((current) => !current)}
            >
              {expanded ? <ChevronDownIcon /> : <ChevronUpIcon />}
            </Button>
          }
          label={expanded ? gt`Collapse Tess Voice` : gt`Expand Tess Voice`}
        />
      )}
      <SharedTooltipTrigger
        render={
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Hide voice bar`}
            onClick={() => setBarVisible(false)}
          >
            <XIcon />
          </Button>
        }
        label={
          settings.tessWakeWordEnabled
            ? gt`Hide voice bar. The wake word stays on.`
            : gt`Hide voice bar`
        }
      />
    </>
  );

  if (popout) {
    return createPortal(
      <PortalContainerContext value={popout.document.body}>
        <div
          data-slot="tess-voice-popout"
          className="flex h-dvh flex-col gap-2 overflow-y-auto bg-popover p-3 text-foreground"
        >
          <div className="min-h-0 flex-1">{panelBody}</div>
          <div className="flex items-center gap-1 rounded-full border border-border/80 p-1">
            {controlBar}
          </div>
        </div>
      </PortalContainerContext>,
      popout.document.body,
    );
  }

  return (
    <div
      ref={hudRef}
      data-slot="tess-voice-hud"
      style={{ bottom: bottomOffset }}
      className="pointer-events-none fixed right-4 z-90 flex max-w-[min(22rem,calc(100vw-2rem))] flex-col items-end gap-2 [-webkit-app-region:no-drag]"
    >
      {expanded ? (
        <div className="pointer-events-auto w-80 max-w-full rounded-xl border border-border/80 bg-popover/95 p-3 shadow-xl backdrop-blur-md">
          {panelBody}
        </div>
      ) : tess.state.micBlocked ||
        tess.state.wakeMicBlocked ||
        tess.state.pendingConfirmation ? (
        <div className="pointer-events-auto flex max-w-full items-center gap-1.5 rounded-full border border-border/80 bg-popover/95 px-2.5 py-1 text-xs shadow-lg backdrop-blur-md">
          {tess.state.micBlocked || tess.state.wakeMicBlocked ? (
            <>
              <span className="truncate text-destructive">
                {tess.state.error ?? gt`Microphone unavailable`}
              </span>
              <Button type="button" size="xs" variant="outline" onClick={tess.retryWakeWord}>
                <T>Retry microphone</T>
              </Button>
            </>
          ) : (
            <>
              <span className="max-w-44 truncate">{tess.state.pendingConfirmation}</span>
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={tess.cancelPendingConfirmation}
              >
                <T>Cancel</T>
              </Button>
            </>
          )}
        </div>
      ) : null}
      <div className="pointer-events-auto flex max-w-full items-center gap-1 rounded-full border border-border/80 bg-popover/95 p-1 shadow-lg backdrop-blur-md">
        {controlBar}
      </div>
    </div>
  );
}
