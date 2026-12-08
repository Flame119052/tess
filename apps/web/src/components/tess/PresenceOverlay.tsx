import type { DesktopPresenceState } from "@t3tools/contracts";

import { TessMark } from "../TessMark";
import { useGT } from "gt-react";
import { useEffect, useState, type CSSProperties } from "react";

export function useTransparentOverlayDocument() {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the overlay document transparent while the native window is mounted
  useEffect(() => {
    const html = document.documentElement;
    const body = document.body;
    const previousHtml = html.style.background;
    const previousBody = body.style.background;
    html.style.background = "transparent";
    body.style.background = "transparent";
    return () => {
      html.style.background = previousHtml;
      body.style.background = previousBody;
    };
  }, []);
}

const stopShortcut = navigator.userAgent.includes("Mac") ? "Cmd+Shift+Esc" : "Ctrl+Shift+Esc";

export function GlowOverlay() {
  useTransparentOverlayDocument();
  const gt = useGT();
  const presence = usePresenceState();
  const params = new URLSearchParams(window.location.search);
  const screenTask = params.get("task") ?? presence.screenTask ?? null;
  const screenNow = params.get("now") ?? presence.screenNow ?? null;
  const [cardCollapsed, setCardCollapsed] = useState(params.get("collapsed") === "1");
  const [cardQuiet, setCardQuiet] = useState(false);
  const [harnessAction] = useState(() => {
    const x = Number(params.get("clickx"));
    const y = Number(params.get("clicky"));
    return Number.isFinite(x) && Number.isFinite(y) && params.has("clickx") && params.has("clicky")
      ? {
          action: params.get("clickaction") ?? "click",
          at: new Date().toISOString(),
          x,
          y,
        }
      : null;
  });
  const action = harnessAction ?? presence.screenAction ?? null;
  const actionKey = action ? `${action.at}:${action.action}:${action.x ?? ""}:${action.y ?? ""}` : null;
  const [visibleActionKey, setVisibleActionKey] = useState<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- owns the 1.2s target-highlight fade after a real screen-control action arrives
  useEffect(() => {
    if (!action || !actionKey) return;
    const age = Date.now() - Date.parse(action.at);
    if (harnessAction === null && (age > 1_500 || age < -1_000)) return;
    const showTimer = window.setTimeout(() => setVisibleActionKey(actionKey), 0);
    const hideTimer = window.setTimeout(() => setVisibleActionKey(null), 1_200);
    return () => {
      window.clearTimeout(showTimer);
      window.clearTimeout(hideTimer);
    };
  }, [action, actionKey, harnessAction]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- forwards exact button hit regions to the native click-through overlay window
  useEffect(() => {
    let interactive = false;
    let leaveHitTest = 0;
    let restoreCard = 0;
    const setInteractive = (next: boolean) => {
      if (interactive === next) return;
      interactive = next;
      void window.desktopBridge?.setPresenceGlowInteractive?.(next);
    };
    const hit = (x: number, y: number, selector: string) =>
      Array.from(document.querySelectorAll(selector)).some((element) => {
        const rect = element.getBoundingClientRect();
        return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
      });
    const move = (event: MouseEvent) => {
      const overButton = hit(event.clientX, event.clientY, "[data-presence-interactive]");
      window.clearTimeout(leaveHitTest);
      if (overButton) {
        setInteractive(true);
      } else {
        leaveHitTest = window.setTimeout(() => setInteractive(false), 140);
      }
      const overCard = hit(event.clientX, event.clientY, "[data-tess-task-card]");
      window.clearTimeout(restoreCard);
      if (overCard) {
        setCardQuiet(true);
      } else {
        restoreCard = window.setTimeout(() => setCardQuiet(false), 180);
      }
    };
    window.addEventListener("mousemove", move, true);
    return () => {
      window.removeEventListener("mousemove", move, true);
      window.clearTimeout(leaveHitTest);
      window.clearTimeout(restoreCard);
      setInteractive(false);
    };
  }, []);
  const stop = () => void window.desktopBridge?.presenceAction?.("stop-all");
  const hasTaskCard = screenTask !== null || screenNow !== null;
  return (
    <div
      className="fixed inset-0 overflow-hidden"
      style={{ pointerEvents: "none", animation: "tess-presence-overlay-in 200ms ease-out both" }}
    >
      <style>{`
        @keyframes tess-presence-overlay-in {
          from { opacity: 0; }
          to { opacity: 1; }
        }
        @keyframes tess-presence-bloom-breathe {
          0%, 100% { opacity: .38; }
          50% { opacity: .58; }
        }
        @keyframes tess-presence-pill-in {
          from { opacity: 0; transform: translateY(-5px); }
          to { opacity: 1; transform: translateY(0); }
        }
        [data-tess-glow-edge] {
          position: absolute;
          inset: 2px;
          overflow: hidden;
          border-radius: 24px;
          opacity: .96;
        }
        [data-tess-glow-strip] {
          position: absolute;
          opacity: .94;
          filter: saturate(1.3) drop-shadow(0 0 4px rgba(255,218,145,.95)) drop-shadow(0 0 13px rgba(255,190,92,.62)) drop-shadow(0 0 26px rgba(45,212,191,.38));
          animation: tess-presence-edge-breathe 5.4s ease-in-out infinite;
        }
        [data-tess-glow-strip="top"], [data-tess-glow-strip="bottom"] {
          left: 7px;
          right: 7px;
          height: 4px;
          background: linear-gradient(90deg,
            rgba(255,190,92,.28) 0%, rgba(255,214,132,1) 13%,
            rgba(93,229,211,.8) 34%, rgba(151,117,250,.48) 52%,
            rgba(255,226,158,1) 72%, rgba(77,232,214,.86) 88%,
            rgba(255,190,92,.08) 100%);
          background-size: 240% 100%;
          animation: tess-presence-edge-breathe 5.4s ease-in-out infinite,
            tess-presence-edge-flow-x 14s linear infinite;
        }
        [data-tess-glow-strip="top"] { top: 0; border-radius: 0 0 999px 999px; }
        [data-tess-glow-strip="bottom"] { bottom: 0; border-radius: 999px 999px 0 0; animation-direction: normal, reverse; }
        [data-tess-glow-strip="left"], [data-tess-glow-strip="right"] {
          top: 7px;
          bottom: 7px;
          width: 4px;
          background: linear-gradient(180deg,
            rgba(255,190,92,.28) 0%, rgba(93,229,211,.94) 16%,
            rgba(255,214,132,1) 38%, rgba(151,117,250,.66) 57%,
            rgba(45,212,191,.62) 79%, rgba(255,190,92,.08) 100%);
          background-size: 100% 240%;
          animation: tess-presence-edge-breathe 5.4s ease-in-out infinite,
            tess-presence-edge-flow-y 16s linear infinite;
        }
        [data-tess-glow-strip="left"] { left: 0; border-radius: 0 999px 999px 0; }
        [data-tess-glow-strip="right"] { right: 0; border-radius: 999px 0 0 999px; animation-direction: normal, reverse; }
        [data-tess-glow-comet] {
          position: absolute;
          width: 46px;
          height: 7px;
          border-radius: 999px;
          background: linear-gradient(90deg, transparent, rgba(255,248,214,.96) 45%, rgba(101,240,222,.78), transparent);
          filter: blur(.8px) drop-shadow(0 0 7px rgba(255,216,135,.82));
          offset-path: inset(3px round 21px);
          animation: tess-presence-comet-travel 10.5s linear infinite;
          opacity: .92;
        }
        [data-tess-glow-bloom] {
          position: absolute;
          inset: 0;
          border-radius: 24px;
          pointer-events: none;
          box-shadow:
            inset 0 0 4px rgba(255,220,148,.62),
            inset 0 0 18px rgba(255,190,82,.34),
            inset 0 0 44px rgba(68,224,205,.22),
            inset 0 0 72px rgba(129,104,235,.13);
          animation: tess-presence-bloom-breathe 5.8s ease-in-out infinite;
        }
        @keyframes tess-presence-comet-travel {
          from { offset-distance: 0%; }
          to { offset-distance: 100%; }
        }
        @keyframes tess-presence-edge-flow-x {
          from { background-position-x: 0%; }
          to { background-position-x: 240%; }
        }
        @keyframes tess-presence-edge-flow-y {
          from { background-position-y: 0%; }
          to { background-position-y: 240%; }
        }
        @keyframes tess-presence-edge-breathe {
          0%, 100% { opacity: .62; }
          50% { opacity: .96; }
        }
        [data-tess-action-target] {
          position: absolute;
          width: 72px;
          height: 72px;
          margin: -36px 0 0 -36px;
          border-radius: 999px;
          border: 2px solid rgba(255,224,153,.96);
          box-shadow:
            0 0 16px rgba(255,196,97,.95),
            0 0 42px rgba(45,212,191,.52),
            inset 0 0 15px rgba(255,226,168,.32);
          animation: tess-presence-action-target 1.2s ease-out both;
        }
        [data-tess-action-target]::after {
          content: "";
          position: absolute;
          inset: 11px;
          border-radius: inherit;
          border: 2px solid rgba(95,231,214,.9);
          box-shadow: 0 0 18px rgba(45,212,191,.58);
        }
        [data-tess-action-label] {
          position: absolute;
          left: 50%;
          top: calc(100% + 8px);
          transform: translateX(-50%);
          white-space: nowrap;
          border: 1px solid rgba(255,255,255,.12);
          border-radius: 999px;
          background: rgba(0,0,0,.62);
          padding: 4px 8px;
          color: rgba(255,255,255,.86);
          font-size: 11px;
          backdrop-filter: blur(16px);
        }
        @keyframes tess-presence-action-target {
          0% { opacity: 0; transform: scale(.5); }
          14% { opacity: 1; }
          100% { opacity: 0; transform: scale(1.34); }
        }
        @media (prefers-reduced-motion: reduce) {
          [data-tess-glow-strip], [data-tess-glow-comet], [data-tess-glow-bloom] {
            animation: none !important;
          }
        }
      `}</style>
      <div aria-hidden="true" data-tess-glow-bloom />
      <div aria-hidden="true" data-tess-glow-edge>
        <div data-tess-glow-strip="top" />
        <div data-tess-glow-strip="right" />
        <div data-tess-glow-strip="bottom" />
        <div data-tess-glow-strip="left" />
        <div data-tess-glow-comet />
      </div>

      {action &&
      visibleActionKey === actionKey &&
      typeof action.x === "number" &&
      typeof action.y === "number" ? (
        <div
          aria-hidden="true"
          data-tess-action-target
          style={{
            left: action.x - Number(params.get("originx") ?? 0),
            top: action.y - Number(params.get("originy") ?? 0),
          }}
        >
          <span data-tess-action-label>
            {action.action === "click"
              ? gt`Click`
              : action.action === "type"
                ? gt`Type`
                : action.action}
          </span>
        </div>
      ) : null}

      <div
        className="absolute left-1/2 top-3 flex -translate-x-1/2 items-center gap-2 rounded-full border border-white/10 bg-black/58 py-1.5 pl-2.5 pr-1.5 text-xs font-medium text-white/86 backdrop-blur-xl"
        style={{
          animation: "tess-presence-pill-in 180ms ease-out both",
          boxShadow: "0 10px 34px rgba(0,0,0,.32)",
        }}
      >
        <TessMark size={17} state="working" />
        <span>{gt`Tess is using your screen`}</span>
        <span className="rounded-full border border-white/10 px-1.5 py-0.5 text-3xs text-white/50">
          {stopShortcut}
        </span>
        <button
          data-presence-interactive
          type="button"
          onClick={stop}
          className="rounded-full border border-white/10 px-2 py-0.5 text-3xs font-semibold text-white/78 transition-colors hover:bg-white/10 hover:text-white"
          style={{ pointerEvents: "auto" }}
        >
          {gt`Stop`}
        </button>
      </div>

      {hasTaskCard ? (
        cardCollapsed ? (
          <div className="absolute right-4 top-4 flex items-center gap-2 rounded-full border border-white/10 bg-black/54 py-1.5 pl-2 pr-1.5 text-xs text-white/78 shadow-lg backdrop-blur-xl">
            <TessMark size={15} state="working" />
            <span>{gt`Task`}</span>
            <button
              data-presence-interactive
              type="button"
              onClick={() => setCardCollapsed(false)}
              className="rounded-full border border-white/10 px-2 py-0.5 text-3xs text-white/65 transition-colors hover:bg-white/10 hover:text-white"
              style={{ pointerEvents: "auto" }}
            >
              {gt`Show`}
            </button>
          </div>
        ) : (
          <section
            data-tess-task-card
            aria-label={gt`Tess screen task`}
            className="absolute right-4 top-4 w-80 rounded-3xl border border-white/10 bg-black/78 p-4 text-white backdrop-blur-2xl backdrop-saturate-150 transition-opacity duration-200"
            style={{
              opacity: cardQuiet ? 0.25 : 1,
              boxShadow: "0 18px 60px rgba(0,0,0,.48), inset 0 1px 0 rgba(255,255,255,.08), inset 0 0 0 1px rgba(255,255,255,.045)",
            }}
          >
            <div className="flex items-start gap-3">
              <TessMark size={22} state="working" />
              <div className="min-w-0 flex-1">
                <h2 className="font-tess-display text-lg leading-tight text-white/94">{gt`Tess is at work`}</h2>
                {screenTask ? (
                  <p className="mt-2 text-sm leading-5 text-white/72">
                    <span className="text-white/46">{gt`Goal:`}</span> {screenTask}
                  </p>
                ) : null}
              </div>
              <button
                data-presence-interactive
                type="button"
                onClick={() => setCardCollapsed(true)}
                className="rounded-full border border-white/10 px-2 py-1 text-3xs text-white/62 transition-colors hover:bg-white/10 hover:text-white"
                style={{ pointerEvents: "auto" }}
              >
                {gt`Hide`}
              </button>
            </div>
            {screenNow ? (
              <div className="mt-3 text-sm leading-5 text-white/78">
                <span
                  className="mr-2 inline-block size-1.5 rounded-full bg-tess-lake align-middle"
                  style={{ boxShadow: "0 0 9px rgba(45,212,191,.9)", animation: "tess-presence-edge-breathe 2.2s ease-in-out infinite" }}
                />
                <span className="text-white/46">{gt`Now:`}</span> {screenNow}
              </div>
            ) : null}
          </section>
        )
      ) : null}
    </div>
  );
}

type PresencePhase = "standby" | "listening" | "thinking" | "speaking" | "muted" | "off";

const phaseColor = (phase: PresencePhase) => {
  switch (phase) {
    case "listening":
      return "#2dd4bf";
    case "thinking":
      return "#f59e0b";
    case "speaking":
      return "#fbbf24";
    case "muted":
      return "#64748b";
    default:
      return "#14b8a6";
  }
};

const normalizePhase = (value: string | null): PresencePhase => {
  if (
    value === "listening" ||
    value === "thinking" ||
    value === "speaking" ||
    value === "muted" ||
    value === "standby" ||
    value === "off"
  )
    return value;
  return "standby";
};

function usePresenceState() {
  const params = new URLSearchParams(window.location.search);
  const fallback: DesktopPresenceState & {
    readonly needsYou: boolean;
    readonly boardActive: boolean;
  } = {
    realScreenActive: false,
    onboardingActive: false,
    introActive: false,
    voiceState: normalizePhase(params.get("phase")),
    muted: params.get("muted") === "1",
    needsYou: params.get("needsYou") === "1",
    boardActive: params.get("board") === "1",
    screenTask: params.get("task"),
    screenNow: params.get("now"),
  };
  const [state, setState] = useState(fallback);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to presence state pushed by the desktop main process
  useEffect(() => {
    const bridge = window.desktopBridge;
    if (!bridge?.getPresenceState) return;
    let dispose: (() => void) | undefined;
    void bridge.getPresenceState().then((next) => setState((current) => ({ ...current, ...next })));
    dispose = bridge.onPresenceState?.((next) => setState((current) => ({ ...current, ...next })));
    return () => dispose?.();
  }, []);
  return state;
}

function BraidOrb({
  phase,
  needsYou,
}: {
  readonly phase: PresencePhase;
  readonly needsYou: boolean;
}) {
  const gt = useGT();
  const color = phaseColor(phase);
  const warm = phase === "listening" ? "#f59e0b" : color;
  return (
    <div
      data-tess-presence-orb-static
      className="relative grid size-full place-items-center overflow-visible rounded-full"
    >
      <div
        aria-hidden="true"
        className="absolute inset-[7%] rounded-full opacity-90"
        style={{
          background: `radial-gradient(circle at 45% 40%, ${warm}66 0%, transparent 34%), radial-gradient(circle at 62% 62%, #2dd4bf55 0%, transparent 40%), radial-gradient(circle, rgba(255,255,255,.12), transparent 62%)`,
          filter: "blur(1px)",
          maskImage: "radial-gradient(circle, black 34%, transparent 59%)",
          WebkitMaskImage: "radial-gradient(circle, black 34%, transparent 59%)",
        }}
      />
      <div
        aria-hidden="true"
        className="absolute inset-[9%] rounded-full"
        style={{
          border: `1px solid ${color}38`,
          boxShadow: `inset 0 0 18px ${color}24, 0 0 28px ${color}24`,
        }}
      />
      <div
        className="relative grid size-[72%] place-items-center"
        style={{
          animation: "tess-presence-orb-breathe 4.6s ease-in-out infinite",
          filter: `drop-shadow(0 0 12px ${color}66)`,
        }}
      >
        <style>{`
          @keyframes tess-presence-orb-breathe {
            0%, 100% { transform: scale(.985); opacity: .88; }
            50% { transform: scale(1.025); opacity: 1; }
          }
          @media (prefers-reduced-motion: reduce) {
            [data-tess-presence-orb-static], [data-tess-presence-orb-static] * { animation: none !important; }
          }
        `}</style>
        <TessMark size="100%" state={needsYou ? "needs" : "working"} />
      </div>
      {needsYou ? (
        <div
          aria-label={gt`Tess needs you`}
          className="absolute bottom-[8%] right-[8%] size-[22%] rounded-full"
          style={{
            background: "radial-gradient(circle, #fecaca 0%, #ef4444 42%, transparent 72%)",
            boxShadow: "0 0 16px rgba(239,68,68,.85)",
          }}
        />
      ) : null}
    </div>
  );
}

export function FloatingOrbOverlay() {
  useTransparentOverlayDocument();
  const gt = useGT();
  const state = usePresenceState();
  const params = new URLSearchParams(window.location.search);
  const phase = normalizePhase(params.get("phase") ?? state.voiceState);
  const boardActive = params.get("board") === "1" || state.boardActive === true;
  const needsYou = params.get("needsYou") === "1" || state.needsYou === true;
  const phaseLabel =
    phase === "listening"
      ? gt`Listening`
      : phase === "thinking"
        ? gt`Thinking`
        : phase === "speaking"
          ? gt`Speaking`
          : phase === "muted"
            ? gt`Muted`
            : phase === "off"
              ? gt`Off`
              : gt`Standby`;
  const [hovered, setHovered] = useState(false);
  const compact = window.innerWidth < 88;
  const click = () => void window.desktopBridge?.presenceAction?.("reveal");
  const mute = (event: React.MouseEvent) => {
    event.stopPropagation();
    void window.desktopBridge?.presenceAction?.("toggle-mute");
  };
  const dragStyle = { WebkitAppRegion: "drag" } as CSSProperties;
  const noDragStyle = { WebkitAppRegion: "no-drag" } as CSSProperties;
  return (
    <div
      className="fixed inset-0 grid place-items-center overflow-hidden"
      style={dragStyle}
      onMouseMove={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      <button
        type="button"
        aria-label={gt`Bring Tess forward`}
        onClick={click}
        className="relative size-full cursor-pointer appearance-none border-0 bg-transparent p-0 outline-none"
        style={dragStyle}
      >
        <BraidOrb phase={phase} needsYou={needsYou} />
      </button>
      {boardActive ? (
        <div
          className="absolute right-[5%] top-[5%] grid size-[28%] place-items-center rounded-full border border-white/15 bg-black/60 text-white/85 shadow-lg"
          style={noDragStyle}
          aria-label={gt`Tess is drawing on the board`}
        >
          <svg
            viewBox="0 0 24 24"
            className="size-[62%]"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
          >
            <rect x="4" y="5" width="16" height="12" rx="2" />
            <path d="M8 21h8M12 17v4M8 9l3 3 5-5" />
          </svg>
        </div>
      ) : null}
      <div
        className={`pointer-events-none absolute inset-x-0 bottom-0 flex items-center justify-center gap-1 rounded-b-full pb-1 transition-opacity ${hovered ? "opacity-100" : "opacity-0"}`}
      >
        {compact ? null : (
          <span className="rounded-full border border-white/10 bg-black/42 px-1.5 py-0.5 text-3xs text-white/80 backdrop-blur-sm">
            {phaseLabel}
          </span>
        )}
        <button
          type="button"
          aria-label={state.muted ? gt`Unmute Tess` : gt`Mute Tess`}
          className="pointer-events-auto grid size-5 place-items-center rounded-full border border-white/10 bg-black/42 text-white/85 backdrop-blur-sm"
          style={noDragStyle}
          onClick={mute}
        >
          {state.muted ? "×" : "♪"}
        </button>
      </div>
      <div
        aria-hidden="true"
        className="absolute bottom-0 right-0 size-6 cursor-nwse-resize"
        style={noDragStyle}
        onPointerDown={(event) => {
          event.preventDefault();
          const startX = event.clientX;
          const start = window.innerWidth;
          const move = (moveEvent: PointerEvent) => {
            const next = Math.max(
              56,
              Math.min(200, Math.round(start + moveEvent.clientX - startX)),
            );
            void window.desktopBridge?.resizePresenceOrb?.(next);
          };
          const up = () => {
            window.removeEventListener("pointermove", move);
            window.removeEventListener("pointerup", up);
          };
          window.addEventListener("pointermove", move);
          window.addEventListener("pointerup", up);
        }}
      />
    </div>
  );
}
