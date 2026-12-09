import { getEnvironmentSpeechStatus } from "@t3tools/client-runtime/voice-input";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  type ComputerUseMode,
  type DesktopSnapShotSetupAction,
  type TessActivityStatusResponse,
  type TessEntityHost,
  type TessEntityTailscaleNode,
} from "@t3tools/contracts";
import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import {
  getTessRuntimeActivity,
  setTessRuntimeActivityEnabled,
  pauseTessRuntimeActivity,
  resumeTessRuntimeActivity,
  excludeTessRuntimeActivityApp,
  includeTessRuntimeActivityApp,
} from "@t3tools/client-runtime/tess-runtime";
import * as Option from "effect/Option";
import { MonitorIcon, MousePointerIcon } from "lucide-react";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { useContext, useEffect, useRef, useState } from "react";

import {
  useClientSettings,
  updateClientSettings,
  usePrimarySettings,
  useUpdatePrimarySettings,
} from "../../hooks/useSettings";
import { useStableCallback } from "../../hooks/useStableCallback";
import { m } from "../../i18n/messages";
import { completeOnboarding } from "../../onboarding/firstRun";
import { useEnvironmentProviders, usePrimaryEnvironmentId } from "../../state/environments";
import { requestMicrophone } from "../../speech/requestMicrophone";
import { runEnvironmentSpeech } from "../../speech/runEnvironmentSpeech";
import { cn } from "~/lib/utils";
import { observeResize } from "~/lib/observeResize";
import { TessOrb } from "../tess/TessOrb";
import { useTessVoice } from "../tess/TessVoiceStrip";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { getProviderSummary } from "../settings/providerStatus";

import { getDesktopSnapShotBridge } from "../../lib/desktopSnapShot";
import { desktopSnapShotAtom, refreshDesktopSnapShotState } from "../../state/desktopSnapShot";
import { useEnvironmentScope, usePreparedConnection } from "../../state/session";
import { PermissionChecklist } from "../permissions/PermissionChecklist";
import { SettingsAppPicker } from "../settings/SettingsAppPicker";
import { voiceChoice } from "./onboardingChoices";
import { TESS_SCORE_TIMELINE, scoreFrame, scheduleTessScore, markTessPrologueSeen } from "./tessScore";
import { VoiceDownloadSetup } from "./TessVoiceDownloadSetup";

const PROLOGUE_STEP_KEY = "tess:prologue-step";

type SetupStepId =
  | "you"
  | "privacy"
  | "voice-download"
  | "voice"
  | "providers"
  | "tailscale"
  | "computers"
  | "permissions"
  | "finish";

const SETUP_STEPS: ReadonlyArray<{ id: SetupStepId }> = [
  { id: "you" },
  { id: "voice-download" },
  { id: "voice" },
  { id: "providers" },
  { id: "tailscale" },
  { id: "computers" },
  { id: "permissions" },
  { id: "privacy" },
  { id: "finish" },
];

const LEGACY_NUMERIC_SETUP_STEPS: ReadonlyArray<SetupStepId> = [
  "you",
  "voice",
  "providers",
  "tailscale",
  "computers",
  "permissions",
  "privacy",
  "finish",
];

function setupStepIndex(id: string): number {
  return SETUP_STEPS.findIndex((step) => step.id === id);
}

function readTessPrologueStep(): number {
  try {
    const value = window.localStorage.getItem(PROLOGUE_STEP_KEY);
    if (value === null) return 0;
    const stepIndex = setupStepIndex(value);
    if (stepIndex >= 0) return stepIndex;
    const legacyIndex = Number(value);
    const legacyId = Number.isInteger(legacyIndex)
      ? LEGACY_NUMERIC_SETUP_STEPS[legacyIndex]
      : undefined;
    return legacyId === undefined ? 0 : Math.max(0, setupStepIndex(legacyId));
  } catch {
    return 0;
  }
}

function writeTessPrologueStep(step: number | null): void {
  try {
    const id = step === null ? undefined : SETUP_STEPS[step]?.id;
    if (id === undefined) window.localStorage.removeItem(PROLOGUE_STEP_KEY);
    else window.localStorage.setItem(PROLOGUE_STEP_KEY, id);
  } catch {
    // Private windows can refuse storage; setup simply restarts.
  }
}

class IntroAmbientAudio {
  private context: AudioContext | null = null;
  private mute: GainNode | null = null;
  private dispose: (() => void) | null = null;
  private startTime = 0;

  start(enabled: boolean): void {
    if (typeof AudioContext === "undefined" || this.context) return;
    const context = new AudioContext();
    this.context = context;
    this.mute = context.createGain();
    this.mute.gain.value = enabled ? 1 : 0;
    this.mute.connect(context.destination);
    this.startTime = context.currentTime + 0.08;
    this.dispose = scheduleTessScore(context, this.mute, this.startTime);
    void context.resume().catch(() => this.stop());
  }

  time(): number | null {
    return this.context ? Math.max(0, this.context.currentTime - this.startTime) : null;
  }

  setEnabled(enabled: boolean): void {
    if (!this.context || !this.mute) return;
    this.mute.gain.cancelScheduledValues(this.context.currentTime);
    this.mute.gain.setTargetAtTime(enabled ? 1 : 0, this.context.currentTime, 0.015);
  }

  visibility(hidden: boolean): void {
    const context = this.context;
    if (!context || context.state === "closed") return;
    void (hidden ? context.suspend() : context.resume()).catch(() => this.stop());
  }

  stop(): void {
    this.dispose?.();
    this.dispose = null;
    this.mute?.disconnect();
    this.mute = null;
    const context = this.context;
    this.context = null;
    if (context && context.state !== "closed") void context.close().catch(() => undefined);
  }
}

const jsonHeaders = { "content-type": "application/json" };
async function getJson<A>(path: string): Promise<A> {
  const response = await fetch(path);
  if (!response.ok) throw new Error(response.statusText);
  return response.json();
}
async function postJson(path: string, body: unknown): Promise<unknown> {
  const response = await fetch(path, {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify(body),
  });
  const payload = (await response.json().catch(() => null)) as {
    error?: string;
    message?: string;
    install?: { message?: string; downloadUrl?: string };
  } | null;
  if (!response.ok) {
    throw new Error(
      payload?.message ?? payload?.install?.message ?? payload?.error ?? response.statusText,
    );
  }
  return payload;
}

type CinematicPerf = {
  mode: "film" | "preview";
  scoreTime: number;
  audioClock: boolean;
  silent: boolean;
  sampleLimit: number;
  frameIntervalsMs: number[];
  drawCostsMs: number[];
  avgFrameMs: number;
  p95FrameMs: number;
  avgDrawMs: number;
  p95DrawMs: number;
  longFrames: number;
  longFrameThresholdMs: number;
  lastFilm: CinematicPerf | undefined;
  frames: number;
  maxDrawMs: number;
  totalDrawMs: number;
  lastFrameMs: number;
  maxFrameMs: number;
  scene: number;
  running: boolean;
};

declare global {
  interface Window {
    __tessCinematicPerf?: CinematicPerf;
  }
}

// Scene time advances only while visible; the canvas owns animation, never React.
function LightTheatre({
  playing = false,
  scene = 0,
  onScene,
  onComplete,
  clock,
}: {
  readonly clock?: () => number | null;
  readonly playing?: boolean;
  readonly scene?: number;
  readonly onScene?: (scene: number) => void;
  readonly onComplete?: () => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const reportScene = useStableCallback((next: number) => onScene?.(next));
  const complete = useStableCallback(() => onComplete?.());
  const readClock = useStableCallback(() => clock?.() ?? null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- owns the canvas renderer, resize subscription, and visibility-aware animation clock
  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d", { alpha: false });
    if (!canvas || !ctx) return;
    const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    const previousPerf = window.__tessCinematicPerf;
    const perf: CinematicPerf = {
      mode: playing ? "film" : "preview",
      scoreTime: 0,
      audioClock: false,
      silent: false,
      sampleLimit: 180,
      frameIntervalsMs: [],
      drawCostsMs: [],
      avgFrameMs: 0,
      p95FrameMs: 0,
      avgDrawMs: 0,
      p95DrawMs: 0,
      longFrames: 0,
      longFrameThresholdMs: 50,
      lastFilm: playing
        ? undefined
        : previousPerf?.mode === "film"
          ? previousPerf
          : previousPerf?.lastFilm,
      frames: 0,
      maxDrawMs: 0,
      totalDrawMs: 0,
      lastFrameMs: 0,
      maxFrameMs: 0,
      scene,
      running: true,
    };
    if (import.meta.env.DEV) window.__tessCinematicPerf = perf;
    let width = 1;
    let height = 1;
    let frame = 0;
    let last = 0;
    let elapsed = 0;
    let filmSeconds = 0;
    let previousScene = -1;
    let pointerX = 0;
    let pointerY = 0;
    let lakeDepth: CanvasGradient;
    let violetDepth: CanvasGradient;
    const resize = () => {
      const bounds = canvas.getBoundingClientRect();
      width = Math.max(1, bounds.width);
      height = Math.max(1, bounds.height);
      const ratio = Math.min(window.devicePixelRatio || 1, 1.5);
      canvas.width = Math.round(width * ratio);
      canvas.height = Math.round(height * ratio);
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
      const size = Math.min(width, height);
      lakeDepth = ctx.createRadialGradient(
        width * 0.28,
        height * 0.56,
        0,
        width * 0.28,
        height * 0.56,
        size * 0.65,
      );
      lakeDepth.addColorStop(0, "#1b776522");
      lakeDepth.addColorStop(1, "transparent");
      violetDepth = ctx.createRadialGradient(
        width * 0.8,
        height * 0.28,
        0,
        width * 0.8,
        height * 0.28,
        size * 0.55,
      );
      violetDepth.addColorStop(0, "#7057a31c");
      violetDepth.addColorStop(1, "transparent");
    };
    const unobserve = observeResize(canvas, () => {
      resize();
      resume();
    });
    resize();
    const point = (event: PointerEvent) => {
      if (motion.matches) return;
      const bounds = canvas.getBoundingClientRect();
      pointerX = ((event.clientX - bounds.left) / width - 0.5) * 24;
      pointerY = ((event.clientY - bounds.top) / height - 0.5) * 16;
    };
    canvas.addEventListener("pointermove", point);
    const glow = (x: number, y: number, radius: number, color: string) => {
      const gradient = ctx.createRadialGradient(x, y, 0, x, y, radius);
      gradient.addColorStop(0, color);
      gradient.addColorStop(1, "transparent");
      ctx.fillStyle = gradient;
      ctx.fillRect(x - radius, y - radius, radius * 2, radius * 2);
    };
    const draw = (now: number) => {
      if (document.hidden) {
        last = 0;
        perf.running = false;
        return;
      }
      if (last && motion.matches && !playing && now - last < 1000) {
        frame = requestAnimationFrame(draw);
        return;
      }
      const drawStartedAt = performance.now();
      const delta = last ? now - last : 1000 / 30;
      const measuredInterval = last !== 0;
      last = now;
      elapsed += delta / 1000;
      const audioTime = playing ? readClock() : null;
      filmSeconds = audioTime ?? filmSeconds + delta / 1000;
      const score = scoreFrame(filmSeconds);
      const active = playing ? score.scene : scene;
      if (active !== previousScene) {
        previousScene = active;
        reportScene(active);
      }
      const t = motion.matches
        ? 2.4
        : (playing ? filmSeconds : elapsed) * (1 + (playing ? score.energy * 2 : 0));
      const progress = motion.matches ? 0.6 : playing ? score.progress : (t % 6) / 6;
      const pulse = playing && !motion.matches ? score.pulse : 0;
      const envelope = playing ? 0.7 + pulse * 0.3 : 1;
      const size = Math.min(width, height);
      const landing =
        playing && active === 9 && !motion.matches ? Math.max(0, (progress - 0.6) / 0.4) : 0;
      const glide = landing * landing * (3 - 2 * landing);
      const cx = width / 2 + pointerX - glide * width * 0.38;
      const cy = height * 0.46 + pointerY - glide * height * 0.36;
      ctx.fillStyle = playing && score.silent ? "#000000" : "#03080b";
      ctx.fillRect(0, 0, width, height);
      if (!playing || !score.silent) {
        ctx.fillStyle = lakeDepth;
        ctx.fillRect(0, 0, width, height);
        ctx.fillStyle = violetDepth;
        ctx.fillRect(0, 0, width, height);
        ctx.save();
        ctx.globalAlpha = Math.max(0.1, envelope);
        ctx.lineWidth = 1;
        for (let i = 0; i < 64; i++) {
          const x = (i * 137.5) % width;
          const y = (((i * 89.7 - t * (2 + (i % 4))) % height) + height) % height;
          ctx.fillStyle = i % 3 ? "#a7d9cc55" : "#ffcf8b77";
          ctx.fillRect(x, y, 1, 1);
        }
        const radius =
          (active === 0
            ? 3 + progress * 12
            : active === 9
              ? 2 + size * 0.095 * Math.min(1, (motion.matches ? 0.6 : score.progress) * 2)
              : size * 0.095) *
          (1 - glide * 0.65) *
          (1 + pulse * 0.12);
        glow(cx, cy, radius * 3.5, "#e8ac5640");
        glow(cx, cy, radius, "#ffd99fdc");
        if (active === 0) {
          ctx.strokeStyle = "#ffdcaa";
          ctx.beginPath();
          ctx.moveTo(cx, cy - size * 0.35 * (1 - progress));
          ctx.lineTo(cx, cy);
          ctx.stroke();
        }
        // The same strands become an orb, a voice, windows, a board, and a network.
        const strandCount = playing && active === 6 ? 10 + Math.round(score.energy * 14) : 10;
        for (let i = 0; i < strandCount; i++) {
          ctx.strokeStyle = i % 3 === 0 ? "#e8b47588" : i % 3 === 1 ? "#7bcbb46a" : "#a293d24a";
          ctx.beginPath();
          for (let j = 0; j <= 64; j++) {
            const u = j / 64;
            let x = cx;
            let y = cy;
            if (active <= 1 || active === 9) {
              const angle = u * Math.PI * 2;
              const r = radius * (1 + 0.16 * Math.sin(angle * 3 + t + i));
              x += Math.cos(angle + i * 0.19) * r * (1 + i * 0.035);
              y += Math.sin(angle) * r * Math.cos(i * 0.19 + t * 0.2);
            } else if (active === 2) {
              x += (u - 0.5) * size * 1.1;
              y +=
                Math.sin(u * 18 - t * 2 + i * 0.22) * Math.sin(u * Math.PI) * size * 0.09 +
                (i - 9) * 2;
            } else if (active === 6 || active === 7) {
              x += (u - 0.5) * size * 1.15;
              y += Math.sin((u * Math.PI) / 2) * (i - 8.5) * size * 0.038 + Math.sin(t + u * 8) * 5;
            } else continue;
            if (j === 0) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
          }
          ctx.stroke();
        }
        if (active === 3 || active === 4) {
          for (let i = 0; i < 3; i++) {
            const x = cx - size * 0.32 + i * size * 0.09;
            const y = cy - size * 0.21 + i * size * 0.06;
            ctx.strokeStyle = i === 2 ? "#85d8bf99" : "#93afc33a";
            ctx.beginPath();
            ctx.roundRect(x, y, size * 0.48, size * 0.3, 10);
            ctx.stroke();
            ctx.beginPath();
            ctx.moveTo(x + 12, y + 23);
            ctx.lineTo(x + size * 0.48 - 12, y + 23);
            ctx.stroke();
            for (let line = 0; line < 3; line++) {
              ctx.fillStyle = "#a8d6cb33";
              ctx.fillRect(x + 18, y + 42 + line * 16, size * (0.22 - line * 0.04), 2);
            }
          }
          if (active === 4) {
            const sweep = (Math.sin(t) + 1) / 2;
            glow(
              cx - size * 0.32 + sweep * size * 0.66,
              cy - size * 0.21,
              size * 0.28,
              "#6df2c986",
            );
            glow(cx + size * 0.3, cy + size * 0.2, size * 0.12, "#f6c278b0");
          }
        }
        if (active === 5) {
          ctx.strokeStyle = "#b5ded0bb";
          ctx.lineWidth = 1.7;
          for (let i = 0; i < 5; i++) {
            const x = cx + ((i % 3) - 1) * size * 0.25;
            const y = cy + (Math.floor(i / 3) - 0.5) * size * 0.22;
            ctx.setLineDash([size * 0.7]);
            ctx.lineDashOffset = size * 0.7 * (1 - Math.min(1, progress * 2));
            ctx.beginPath();
            ctx.roundRect(x - size * 0.09, y - size * 0.055, size * 0.18, size * 0.11, 12);
            ctx.stroke();
            ctx.setLineDash([]);
            if (i < 4) {
              ctx.beginPath();
              ctx.moveTo(x, y + size * 0.06);
              ctx.bezierCurveTo(x + 30, y + 70, cx, cy, cx + size * 0.16, cy + size * 0.16);
              ctx.stroke();
            }
          }
        }
        if (active === 10) {
          const boom = Math.min(1, Math.max(0, score.progress));
          const flash = Math.pow(1 - boom, 1.6);
          ctx.save();
          ctx.globalCompositeOperation = "lighter";
          const core = ctx.createRadialGradient(cx, cy, 0, cx, cy, size * (0.34 + boom * 0.24));
          core.addColorStop(0, `rgba(255,255,250,${1 * flash})`);
          core.addColorStop(0.28, `rgba(255,248,218,${0.95 * flash})`);
          core.addColorStop(0.43, `rgba(255,231,166,${0.82 * flash})`);
          core.addColorStop(0.62, `rgba(255,179,83,${0.34 * flash})`);
          core.addColorStop(1, "transparent");
          ctx.fillStyle = core;
          ctx.fillRect(0, 0, width, height);
          ctx.fillStyle = `rgba(255,244,218,${0.16 * flash})`;
          ctx.fillRect(0, 0, width, height);
          for (let i = 0; i < 34; i++) {
            const angle = (i / 34) * Math.PI * 2 + Math.sin(i * 17.31) * 0.08;
            const inner = size * (0.05 + boom * 0.1);
            const outer = size * (0.28 + boom * (0.58 + (i % 5) * 0.06));
            const chroma = i % 3;
            ctx.strokeStyle =
              chroma === 0
                ? `rgba(255,246,213,${0.88 * flash})`
                : chroma === 1
                  ? `rgba(255,178,91,${0.62 * flash})`
                  : `rgba(91,234,220,${0.48 * flash})`;
            ctx.lineWidth = chroma === 0 ? 2.2 : 1.15;
            ctx.beginPath();
            ctx.moveTo(cx + Math.cos(angle) * inner, cy + Math.sin(angle) * inner);
            ctx.lineTo(cx + Math.cos(angle) * outer, cy + Math.sin(angle) * outer);
            ctx.stroke();
          }
          for (const [offset, color] of [
            [-4, "rgba(255,91,105,.34)"],
            [4, "rgba(82,226,255,.34)"],
          ] as const) {
            ctx.strokeStyle = color;
            ctx.lineWidth = 1.4;
            ctx.beginPath();
            ctx.arc(cx + offset, cy, size * (0.16 + boom * 0.24), 0, Math.PI * 2);
            ctx.stroke();
          }
          ctx.strokeStyle = `rgba(255,244,210,${0.9 * (1 - boom * 0.45)})`;
          ctx.lineWidth = 3.5;
          ctx.beginPath();
          ctx.arc(cx, cy, size * (0.12 + boom * 0.58), 0, Math.PI * 2);
          ctx.stroke();
          ctx.strokeStyle = `rgba(88,231,218,${0.42 * (1 - boom)})`;
          ctx.lineWidth = 9;
          ctx.beginPath();
          ctx.arc(cx, cy, size * (0.09 + boom * 0.5), 0, Math.PI * 2);
          ctx.stroke();
          ctx.restore();
        }
        if (active === 6 && !motion.matches) {
          for (let i = 0; i < 9; i++) {
            const u = (t * 0.14 + i * 0.11) % 1;
            glow(
              cx + (u - 0.5) * size * 1.15,
              cy +
                Math.sin((u * Math.PI) / 2) * (i * 2 - 8.5) * size * 0.038 +
                Math.sin(t + u * 8) * 5,
              5,
              "#f6d3a7cc",
            );
          }
        }
        if (!playing && scene === 7) {
          for (let i = 0; i < 7; i++) {
            const angle = (i * Math.PI * 2) / 7;
            glow(
              cx + Math.cos(angle) * size * 0.33,
              cy + Math.sin(angle) * size * 0.26,
              12,
              "#9be3cddd",
            );
          }
        }
        if (playing && !motion.matches && active === 10) {
          ctx.fillStyle = `rgba(255, 220, 167, ${0.5 * score.pulse})`;
          ctx.fillRect(0, 0, width, height);
        }
        ctx.restore();
      }
      const cost = performance.now() - drawStartedAt;
      perf.frames++;
      // Keep one bounded window; intervals across visibility/motion/resize resets are excluded.
      if (import.meta.env.DEV) {
        if (measuredInterval) {
          perf.frameIntervalsMs.push(delta);
          if (perf.frameIntervalsMs.length > perf.sampleLimit) perf.frameIntervalsMs.shift();
          if (delta > perf.longFrameThresholdMs) perf.longFrames++;
        }
        perf.drawCostsMs.push(cost);
        if (perf.drawCostsMs.length > perf.sampleLimit) perf.drawCostsMs.shift();
        if (perf.frames % 15 === 0 || (playing && filmSeconds >= TESS_SCORE_TIMELINE.end)) {
          const intervals = perf.frameIntervalsMs.toSorted((a, b) => a - b);
          const costs = perf.drawCostsMs.toSorted((a, b) => a - b);
          perf.avgFrameMs = intervals.length
            ? intervals.reduce((sum, value) => sum + value, 0) / intervals.length
            : 0;
          perf.p95FrameMs = intervals[Math.max(0, Math.ceil(intervals.length * 0.95) - 1)] ?? 0;
          perf.p95DrawMs = costs[Math.max(0, Math.ceil(costs.length * 0.95) - 1)] ?? 0;
        }
      }
      perf.totalDrawMs += cost;
      perf.avgDrawMs = perf.totalDrawMs / perf.frames;
      perf.maxDrawMs = Math.max(perf.maxDrawMs, cost);
      perf.lastFrameMs = delta;
      perf.maxFrameMs = Math.max(perf.maxFrameMs, delta);
      perf.scene = active;
      perf.scoreTime = filmSeconds;
      perf.audioClock = audioTime !== null;
      perf.silent = playing && score.silent;
      if (playing && filmSeconds >= TESS_SCORE_TIMELINE.end) {
        perf.running = false;
        complete();
        return;
      }
      if (!motion.matches || playing) frame = requestAnimationFrame(draw);
      else perf.running = false;
    };
    const resume = () => {
      cancelAnimationFrame(frame);
      last = 0;
      perf.running = !document.hidden;
      if (!document.hidden) frame = requestAnimationFrame(draw);
    };
    const visibility = () => resume();
    document.addEventListener("visibilitychange", visibility);
    motion.addEventListener("change", resume);
    frame = requestAnimationFrame(draw);
    return () => {
      cancelAnimationFrame(frame);
      perf.running = false;
      unobserve();
      canvas.removeEventListener("pointermove", point);
      document.removeEventListener("visibilitychange", visibility);
      motion.removeEventListener("change", resume);
    };
  }, [playing, scene, reportScene, complete, readClock]);
  return <canvas ref={canvasRef} aria-hidden="true" className="absolute inset-0 h-full w-full" />;
}

function CinematicIntro({
  soundOn,
  onToggleSound,
  onBegin,
  onSkip,
  onLater,
  started,
  onComplete,
  clock,
}: {
  readonly clock: () => number | null;
  readonly soundOn: boolean;
  readonly onToggleSound: () => void;
  readonly onBegin: () => void;
  readonly onSkip: () => void;
  readonly onLater: () => void;
  readonly started: boolean;
  readonly onComplete: () => void;
}) {
  const gt = useGT();
  const [scene, setScene] = useState(0);
  const skip = useStableCallback(onSkip);
  const begin = useStableCallback(onBegin);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- binds gesture-to-begin and cinematic skip keys while the intro is mounted
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        event.repeat ||
        ["Tab", "Shift", "Control", "Alt", "Meta"].includes(event.key)
      )
        return;
      if (!started && event.key !== "Escape") {
        if (event.target instanceof Element && event.target.closest("button, input, a")) return;
        event.preventDefault();
        begin();
        return;
      }
      if (
        event.key === "Escape" ||
        ((event.key === " " || event.key === "Enter") &&
          !(event.target instanceof Element && event.target.closest("button, input, a")))
      ) {
        event.preventDefault();
        skip();
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [started, skip, begin]);
  const captions = [
    gt`Every beginning starts with a spark.`,
    gt`Meet Tess.`,
    gt`She listens.`,
    gt`She sees what you're working on.`,
    gt`She works on your screen, or quietly in the background.`,
    gt`She thinks out loud on a board.`,
    gt`She hands work to agents.`,
    "",
    "",
    gt`And then, a little light becomes Tess.`,
    "",
  ];
  return (
    <div className="absolute inset-0 overflow-hidden">
      <LightTheatre clock={clock} playing={started} onScene={setScene} onComplete={onComplete} />
      <div className="absolute right-5 top-5 z-20 flex items-center gap-3">
        <Button type="button" variant="ghost" aria-pressed={soundOn} onClick={onToggleSound}>
          {soundOn ? gt`Sound on` : gt`Sound off`}
        </Button>
        <Button type="button" variant="ghost" onClick={onSkip}>{gt`Skip`}</Button>
      </div>
      {!started ? (
        <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-end px-6 pb-24 text-center">
          <p className="text-xs tracking-widest text-tess-ember/70">{gt`A FIRST LIGHT`}</p>
          <h1 className="font-tess-display mt-4 text-5xl text-white sm:text-7xl">{gt`Someone is here.`}</h1>
          <p className="mt-4 max-w-sm text-sm leading-6 text-white/60">{gt`A little light. A new way to work. Meet Tess, then make her yours.`}</p>
          <div className="pointer-events-auto mt-7">
            <Button type="button" size="lg" onClick={onBegin}>{gt`Begin`}</Button>
          </div>
          <p className="mt-3 text-xs text-white/45">{gt`Or press any key. Sound begins after you start.`}</p>
        </div>
      ) : scene !== 8 && scene !== 10 ? (
        <div
          className="pointer-events-none absolute inset-x-0 bottom-[16vh] px-6 text-center"
          aria-live="polite"
        >
          <p
            key={scene}
            className="tess-cinema-caption font-tess-display mx-auto max-w-3xl text-3xl leading-tight text-white sm:text-5xl"
          >
            {captions[scene]}
          </p>
          <p className="mt-5 text-3xs tracking-widest text-white/35">{gt`TESS · A POSSIBILITY`}</p>
        </div>
      ) : null}
      <div className="absolute bottom-5 left-5 z-20">
        <Button type="button" variant="ghost" onClick={onLater}>{gt`Set up later`}</Button>
      </div>
    </div>
  );
}

function TypewriterLine({ text }: { readonly text: string }) {
  const [count, setCount] = useState(0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- owns the conversational typewriter timer for Tess's current line
  useEffect(() => {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      const timer = window.setTimeout(() => setCount(text.length), 0);
      return () => window.clearTimeout(timer);
    }
    const interval = window.setInterval(() => {
      setCount((current) => {
        if (current >= text.length) {
          window.clearInterval(interval);
          return current;
        }
        return current + 1;
      });
    }, 24);
    return () => window.clearInterval(interval);
  }, [text]);
  return (
    <span aria-label={text}>
      <span aria-hidden="true">{text.slice(0, count)}</span>
      {count < text.length ? (
        <span aria-hidden="true" className="ml-1 inline-block h-5 w-px translate-y-0.5 bg-tess-ember align-baseline" />
      ) : null}
    </span>
  );
}

function StepShell({
  step,
  index,
  onBack,
  onSkip,
  onNext,
  nextLabel,
  nextDisabled = false,
  children,
}: {
  readonly step: (typeof SETUP_STEPS)[number];
  readonly index: number;
  readonly onBack: () => void;
  readonly onSkip: () => void;
  readonly onNext: () => void;
  readonly nextLabel: string;
  readonly nextDisabled?: boolean;
  readonly children: React.ReactNode;
}) {
  const gt = useGT();
  const tess = useTessVoice();
  const titleFor = (id: SetupStepId) => {
    switch (id) {
      case "you":
        return gt`Let's make this feel like you.`;
      case "privacy":
        return gt`What should stay just yours?`;
      case "voice-download":
        return gt`Shall we give Tess her voice?`;
      case "voice":
        return gt`How shall we talk?`;
      case "providers":
        return gt`Who shall I work with?`;
      case "tailscale":
        return gt`May I meet your other computers?`;
      case "computers":
        return gt`Where shall we work together?`;
      case "permissions":
        return gt`You decide how far I can reach.`;
      case "finish":
        return gt`I'll be here when you need me.`;
    }
  };
  const title = titleFor(step.id);
  const previous = SETUP_STEPS.slice(Math.max(0, index - 2), index).map((item) => titleFor(item.id));
  const scene =
    step.id === "privacy"
      ? 3
      : step.id === "voice" || step.id === "voice-download"
        ? 2
        : step.id === "providers"
          ? 6
          : step.id === "tailscale" || step.id === "computers"
            ? 7
            : step.id === "permissions"
              ? 4
              : 1;
  return (
    <div data-tess-setup className="absolute inset-0 overflow-hidden bg-black text-white">
      <div className="absolute inset-0 opacity-45" aria-hidden="true">
        <LightTheatre key={step.id} scene={scene} />
      </div>
      <div
        aria-hidden="true"
        className="absolute inset-0"
        style={{ background: "radial-gradient(circle at 50% 18%, rgba(255,192,105,.09), transparent 30%), linear-gradient(180deg, rgba(2,6,8,.1), rgba(2,6,8,.62) 46%, rgba(2,6,8,.9))" }}
      />
      <div className="tess-conversation-arrive relative z-10 mx-auto flex h-full w-full max-w-4xl flex-col items-center px-5 py-5 sm:px-8">
        <div className="flex h-16 w-full items-start justify-center gap-4 overflow-hidden" aria-hidden="true">
          {previous.map((line, lineIndex) => (
            <p
              key={`${step.id}-${line}`}
              className="tess-setup-previous font-tess-display max-w-56 truncate text-sm text-white/24"
              style={{ "--line-delay": `${lineIndex * 0.16}s` } as React.CSSProperties}
            >
              {line}
            </p>
          ))}
        </div>
        <div className="relative mt-0 grid size-40 place-items-center sm:size-44">
          <div
            aria-hidden="true"
            className="absolute inset-[-38%] rounded-full blur-xl"
            style={{ background: "radial-gradient(circle, rgba(255,197,111,.18), rgba(45,212,191,.08) 42%, transparent 70%)" }}
          />
          <TessOrb
            phase={tess?.state.phase ?? "idle"}
            needsYou={false}
            levelRef={tess?.levelRef}
            size={172}
          />
        </div>
        <h1 className="font-tess-display mt-2 min-h-20 max-w-3xl text-center text-3xl leading-tight text-white sm:text-5xl">
          <TypewriterLine key={step.id} text={title} />
        </h1>
        <div className="mt-3 flex flex-wrap justify-center gap-1.5" aria-label={gt`Setup progress`}>
          {SETUP_STEPS.map((item, dotIndex) => (
            <span
              key={item.id}
              className={cn(
                "h-1.5 rounded-full transition-all",
                dotIndex === index
                  ? "w-7 bg-tess-ember "
                  : dotIndex < index
                    ? "w-3 bg-tess-lake"
                    : "w-3 bg-white/15",
              )}
            />
          ))}
        </div>
        <div key={index} className="tess-cinema-caption scrollbar-gutter-both mt-5 min-h-0 w-full flex-1 overflow-y-auto px-1 pb-4 sm:px-8">
          <div className="mx-auto max-w-2xl">{children}</div>
        </div>
        <div className="flex w-full max-w-2xl items-center justify-between gap-3 border-t border-white/10 py-4">
          <Button type="button" variant="ghost" onClick={onBack} disabled={index === 0}>
            {gt`Back`}
          </Button>
          <button type="button" onClick={onSkip} className="text-sm text-white/48 transition-colors hover:text-white/85">
            {gt`Skip`}
          </button>
          <Button type="button" onClick={onNext} disabled={nextDisabled}>
            {nextLabel}
          </Button>
        </div>
      </div>
    </div>
  );
}

function YouSetup() {
  const gt = useGT();
  const mode = useClientSettings((settings) => settings.interfaceMode);
  const userName = usePrimarySettings((settings) => settings.tessUserName);
  const updateSettings = useUpdatePrimarySettings();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [nameDraft, setNameDraft] = useState(userName);
  const saveName = (value: string) => {
    const trimmed = value.trim().slice(0, 120);
    if (trimmed === userName) return;
    updateSettings({ tessUserName: trimmed });
  };
  const choose = async (interfaceMode: "simple" | "dev") => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await updateClientSettings({ interfaceMode });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-5">
      <label className="block">
        <span className="text-sm font-medium text-white">{gt`What should Tess call you?`}</span>
        <Input
          value={nameDraft}
          onChange={(event) => setNameDraft(event.target.value)}
          onBlur={() => saveName(nameDraft)}
          onKeyDown={(event) => {
            if (event.key === "Enter") saveName(nameDraft);
          }}
          placeholder={gt`Your name`}
          aria-label={gt`Your name`}
          maxLength={120}
          autoComplete="given-name"
          className="mt-2"
        />
        <span className="mt-1 block text-xs text-white/50">
          {gt`She uses it when she speaks to you. Leave it empty if you prefer no name.`}
        </span>
      </label>
      <p className="text-white/65">{gt`How much would you like to see? You can change this in Settings whenever you like.`}</p>
      <div className="grid gap-3">
        <Button
          size="lg"
          variant={mode === "simple" ? "default" : "outline"}
          disabled={busy}
          aria-pressed={mode === "simple"}
          onClick={() => void choose("simple")}
        >
          {gt`Simple. Keep me focused.`}
        </Button>
        <p className="text-sm text-white/55">{gt`A calmer view, with the details tucked away.`}</p>
        <Button
          size="lg"
          variant={mode === "dev" ? "default" : "outline"}
          disabled={busy}
          aria-pressed={mode === "dev"}
          onClick={() => void choose("dev")}
        >
          {gt`Dev. Show me the details.`}
        </Button>
        <p className="text-sm text-white/55">{gt`Keep the development tools and technical details close at hand.`}</p>
      </div>
      {error ? (
        <p role="alert" className="text-sm text-white/75">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function PrivacySetup() {
  const gt = useGT();
  const environmentId = usePrimaryEnvironmentId();
  const prepared = Option.getOrNull(usePreparedConnection(environmentId));
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  return prepared ? (
    <AwarenessChoices key={environmentId} prepared={prepared} canOperate={canOperate} />
  ) : (
    <p className="text-white/65">{gt`Connect to your server to choose what Tess notices. You can continue and set this up later.`}</p>
  );
}

function AwarenessChoices({
  prepared,
  canOperate,
}: {
  readonly prepared: PreparedConnection;
  readonly canOperate: boolean;
}) {
  const gt = useGT();
  const [data, setData] = useState<TessActivityStatusResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const refresh = useStableCallback(async () => {
    const next = await getTessRuntimeActivity(prepared);
    setData(next);
    setNow(Date.now());
    setError(null);
  });
  const pausedUntil = data?.status.settings.pausedUntil;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refreshes server awareness on entry, focus, and timed pause expiry
  useEffect(() => {
    let active = true;
    const load = () => {
      void getTessRuntimeActivity(prepared)
        .then((next) => {
          if (!active) return;
          setData(next);
          setNow(Date.now());
          setError(null);
        })
        .catch((cause: unknown) => {
          if (active) setError(cause instanceof Error ? cause.message : String(cause));
        });
    };
    load();
    window.addEventListener("focus", load);
    const delay = pausedUntil ? Date.parse(pausedUntil) - Date.now() : 0;
    const timer = delay > 0 ? window.setTimeout(load, delay + 100) : undefined;
    return () => {
      active = false;
      window.removeEventListener("focus", load);
      window.clearTimeout(timer);
    };
  }, [prepared, pausedUntil]);
  const act = async (work: () => Promise<unknown>) => {
    if (!canOperate || busy || !data) return;
    setBusy(true);
    setError(null);
    try {
      await work();
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };
  const status = data?.status;
  const paused = pausedUntil != null && Date.parse(pausedUntil) > now;
  const disabled = !canOperate || busy || !status;
  return (
    <div className="space-y-5">
      <p className="text-sm leading-6 text-white/65">{gt`Choose whether Tess records activity on the connected computer. Your choices here are saved; you can change them or take a break any time.`}</p>
      <label className="flex items-center justify-between gap-4 rounded-2xl border border-white/10 p-4">
        <span>{gt`Context awareness`}</span>
        <Switch
          aria-label={gt`Context awareness`}
          disabled={disabled}
          checked={status?.settings.enabled === true}
          onCheckedChange={(enabled) =>
            void act(() => setTessRuntimeActivityEnabled(prepared, { enabled }))
          }
        />
      </label>
      <p role="status" className="text-sm text-white/65">
        {status
          ? paused
            ? gt`Paused until ${{ time: new Date(pausedUntil ?? "").toLocaleString() }}.`
            : status.recording
              ? gt`Recording activity.`
              : (status.permissionDetail ?? gt`Activity recording is not running.`)
          : gt`Checking awareness status…`}
      </p>
      <div className="flex flex-wrap gap-2">
        <Button
          variant="outline"
          disabled={disabled}
          onClick={() =>
            void act(() => pauseTessRuntimeActivity(prepared, { durationMs: 3_600_000 }))
          }
        >{gt`Pause for 1 hour`}</Button>
        <Button
          variant="ghost"
          disabled={disabled || !paused}
          onClick={() => void act(() => resumeTessRuntimeActivity(prepared))}
        >{gt`Resume now`}</Button>
        <Button
          variant="ghost"
          disabled={busy}
          onClick={() =>
            void refresh().catch((cause: unknown) =>
              setError(cause instanceof Error ? cause.message : String(cause)),
            )
          }
        >{gt`Check again`}</Button>
      </div>
      <section aria-label={gt`Apps never recorded`}>
        <h2 className="font-tess-display text-xl">{gt`Apps never recorded`}</h2>
        <p className="mt-2 text-sm text-white/55">{gt`Add an app name or bundle identifier. This stops future recording; it does not erase existing history.`}</p>
        <SettingsAppPicker
          apps={status?.settings.excludedApps ?? []}
          disabled={disabled}
          onAdd={(app) => void act(() => excludeTessRuntimeActivityApp(prepared, { app }))}
          onRemove={(app) => void act(() => includeTessRuntimeActivityApp(prepared, { app }))}
        />
      </section>
      {!canOperate ? (
        <p className="text-sm text-white/65">{gt`This connection cannot change awareness settings.`}</p>
      ) : null}
      {error ? (
        <p role="alert" className="text-sm text-white/75">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function DesktopPermissionsSetup() {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const { state, refreshError } = useAtomValue(desktopSnapShotAtom);
  const bridge = getDesktopSnapShotBridge();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const grant = async (action: DesktopSnapShotSetupAction) => {
    if (!bridge || busy) return;
    setBusy(true);
    setError(null);
    try {
      await bridge.setupSnapShot(action);
      await refreshDesktopSnapShotState(registry, (cause) => setError(String(cause)));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="space-y-3" aria-label={gt`Desktop permissions`}>
      <h2 className="font-tess-display text-xl">{gt`Desktop permissions`}</h2>
      <p className="text-sm text-white/65">{gt`macOS permissions apply to the desktop app on this device.`}</p>
      {!bridge ? (
        <p className="text-sm text-white/65">{gt`Desktop permissions are unavailable in this browser. Open Tess on your Mac to grant them.`}</p>
      ) : state?.macPermissions ? (
        <PermissionChecklist
          busy={busy}
          permissions={[
            {
              id: "screen-recording",
              icon: <MonitorIcon className="size-5" />,
              title: gt`Screen Recording`,
              description: gt`Let Tess see the screen when you ask her to work there.`,
              granted: state.macPermissions.screenRecording,
              onAllow: () => void grant("allow-screen-recording"),
            },
            {
              id: "accessibility",
              icon: <MousePointerIcon className="size-5" />,
              title: gt`Accessibility`,
              description: gt`Let Tess use the mouse and keyboard in apps you allow.`,
              granted: state.macPermissions.accessibility,
              onAllow: () => void grant("allow-accessibility"),
            },
          ]}
        />
      ) : (
        <p className="text-sm text-white/65">
          {state
            ? gt`macOS permissions are not required on this device.`
            : gt`Permission status is not available yet.`}
        </p>
      )}
      {bridge ? (
        <Button
          variant="ghost"
          disabled={busy}
          onClick={() =>
            void refreshDesktopSnapShotState(registry, (cause) => setError(String(cause)))
          }
        >{gt`Check permissions again`}</Button>
      ) : null}
      {error || refreshError ? (
        <p role="alert" className="text-sm text-white/75">
          {error ?? refreshError?.message}
        </p>
      ) : null}
    </section>
  );
}

function VoiceSetup() {
  const gt = useGT();
  const tess = useTessVoice();
  const update = useUpdatePrimarySettings();
  const wake = usePrimarySettings((settings) => settings.tessWakeWordEnabled);
  const speak = usePrimarySettings((settings) => settings.tessAutoSpeakResponses);
  const outputTier = usePrimarySettings((settings) => settings.ttsOutputTier);
  const [micState, setMicState] = useState<string>(gt`Not requested yet`);
  const [modelState, setModelState] = useState<string>(gt`Checking…`);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the local speech model state when the voice step mounts
  useEffect(() => {
    let cancelled = false;
    if (!tess?.prepared) return;
    void runEnvironmentSpeech(getEnvironmentSpeechStatus(tess.prepared))
      .then((status) => {
        if (cancelled) return;
        setModelState(
          status.supported
            ? status.state === "ready"
              ? gt`Voice: ready`
              : gt`Voice: getting ready`
            : gt`Voice is unavailable here`,
        );
      })
      .catch(() => {
        if (!cancelled) setModelState(gt`Could not check voice yet`);
      });
    return () => {
      cancelled = true;
    };
  }, [gt, tess?.prepared]);

  const requestMic = async () => {
    try {
      const stream = await requestMicrophone("");
      stream.getTracks().forEach((track) => track.stop());
      setMicState(gt`Microphone allowed`);
    } catch (error) {
      setMicState(error instanceof Error ? error.message : String(error));
    }
  };

  const listeningProof =
    tess?.state.phase === "listening" ||
    tess?.state.phase === "thinking" ||
    tess?.state.phase === "speaking";
  const privateVoiceSelected = outputTier === "local-low" || outputTier === "local-high";
  const cloudVoiceSelected = outputTier === "cloud-expressive";
  const chooseTier = (tier: "local-low" | "cloud-expressive") => {
    update(voiceChoice(tier));
  };
  const tierCardClass = (selected: boolean) =>
    cn(
      "block w-full cursor-pointer rounded-2xl border p-4 text-left transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-tess-ember",
      selected
        ? "border-tess-ember/70 bg-tess-ember/10"
        : "border-white/10 bg-white/[0.025] hover:border-white/24",
    );
  return (
    <div className="flex flex-col gap-5 text-white/82">
      <div>
        <p className="leading-6 text-white/68">
          <T>Choose how Tess sounds. Your choice saves as soon as you tap it.</T>
        </p>
        <div role="group" className="mt-3 grid gap-3" aria-label={gt`Tess’s voice`}>
          <button
            type="button"
            aria-pressed={privateVoiceSelected}
            className={tierCardClass(privateVoiceSelected)}
            onClick={() => chooseTier("local-low")}
          >
            <span className="flex items-start justify-between gap-3">
              <span>
                <span className="flex flex-wrap items-center gap-2 text-sm font-medium text-white">
                  <T>Private voice on this computer</T>
                  <span className="rounded-full border border-tess-ember/40 px-2 py-0.5 text-xs text-tess-ember">
                    <T>Recommended</T>
                  </span>
                </span>
                <span className="mt-1 block text-sm text-white/58">
                  <T>Nothing leaves your computer.</T>
                </span>
              </span>
              {privateVoiceSelected ? (
                <span className="mt-1 shrink-0 text-xs text-white/52">{gt`Chosen`}</span>
              ) : null}
            </span>
          </button>
          <button
            type="button"
            aria-pressed={cloudVoiceSelected}
            className={tierCardClass(cloudVoiceSelected)}
            onClick={() => chooseTier("cloud-expressive")}
          >
            <span className="flex items-start justify-between gap-3">
              <span>
                <span className="block text-sm font-medium text-white">
                  <T>Expressive cloud voice</T>
                </span>
                <span className="mt-1 block text-sm text-white/58">
                  <T>Richer, needs internet.</T>
                </span>
              </span>
              {cloudVoiceSelected ? (
                <span className="mt-1 shrink-0 text-xs text-white/52">{gt`Chosen`}</span>
              ) : null}
            </span>
          </button>
        </div>
      </div>
      <p className="leading-6 text-white/68">
        {gt`Tess listens locally for “Hey Tess”. Nothing is always-on until you turn it on here.`}
      </p>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="rounded-2xl border border-white/10 p-4">
          <div className="text-sm font-medium text-white">{gt`Microphone`}</div>
          <p className="mt-1 text-sm text-white/58">{micState}</p>
          <Button
            type="button"
            variant="outline"
            className="mt-3"
            onClick={() => void requestMic()}
          >
            {gt`Allow microphone`}
          </Button>
        </div>
        <div className="rounded-2xl border border-white/10 p-4">
          <div className="text-sm font-medium text-white">{gt`Local speech`}</div>
          <p className="mt-1 text-sm text-white/58">
            {tess?.prepared ? modelState : gt`Voice is not connected yet`}
          </p>
        </div>
      </div>
      <label className="flex items-center justify-between gap-4 rounded-2xl border border-white/10 p-4">
        <span>
          <span className="block text-sm font-medium text-white">{gt`Listen for “Hey Tess”`}</span>
          <span className="mt-1 block text-sm text-white/58">
            {listeningProof
              ? gt`She heard the wake word, and the orb is lit.`
              : gt`Turn it on, then say “Hey Tess”.`}
          </span>
        </span>
        <Switch
          checked={wake}
          onCheckedChange={(on) => void update({ tessWakeWordEnabled: on })}
          aria-label={gt`Listen for Hey Tess`}
        />
      </label>
      <label className="flex items-center justify-between gap-4 rounded-2xl border border-white/10 p-4">
        <span>
          <span className="block text-sm font-medium text-white">{gt`Speak replies`}</span>
          <span className="mt-1 block text-sm text-white/58">{gt`Uses the local voice when it is ready.`}</span>
        </span>
        <Switch
          checked={speak}
          onCheckedChange={(on) => void update({ tessAutoSpeakResponses: on })}
          aria-label={gt`Speak replies`}
        />
      </label>
    </div>
  );
}

function ProvidersSetup() {
  const gt = useGT();
  const navigate = useNavigate();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const providersByEnvironment = useEnvironmentProviders();
  const providers = primaryEnvironmentId
    ? (providersByEnvironment.get(primaryEnvironmentId) ?? [])
    : [];
  return (
    <div className="flex flex-col gap-3 text-white/82">
      <p className="leading-6 text-white/68">{gt`Tess uses the agent providers already detected on this computer.`}</p>
      {providers.length === 0 ? (
        <div className="rounded-2xl border border-white/10 p-4 text-white/60">{gt`No providers have been detected yet.`}</div>
      ) : (
        providers.map((provider) => (
          <div
            key={provider.instanceId}
            className="flex items-center gap-3 rounded-2xl border border-white/10 p-4"
          >
            <div className="min-w-0 flex-1">
              <div className="truncate text-sm font-medium text-white">
                {provider.displayName ?? gt`Provider`}
              </div>
              <div className="mt-1 text-sm text-white/55">
                {getProviderSummary(provider, m).headline}
              </div>
            </div>
            {provider.status === "ready" ? (
              <span className="text-sm text-tess-lake">{gt`Ready`}</span>
            ) : (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void navigate({ to: "/settings/providers" })}
              >
                {gt`Sign in`}
              </Button>
            )}
          </div>
        ))
      )}
    </div>
  );
}

type TailscaleState = {
  readonly available: boolean;
  readonly nodes: readonly TessEntityTailscaleNode[];
  readonly hosts: readonly TessEntityHost[];
  readonly error: string | null;
};

function useTailscaleState() {
  const [state, setState] = useState<TailscaleState>({
    available: false,
    nodes: [],
    hosts: [],
    error: null,
  });
  const refresh = useStableCallback(async () => {
    try {
      const next = await getJson<{
        available: boolean;
        nodes: TessEntityTailscaleNode[];
        hosts: TessEntityHost[];
        error?: string | null;
      }>("/api/tess/entity/tailscale");
      setState({
        available: next.available,
        nodes: next.nodes,
        hosts: next.hosts,
        error: next.error ?? null,
      });
    } catch (error) {
      setState((current) => ({
        ...current,
        error: error instanceof Error ? error.message : String(error),
      }));
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls the existing Tailscale entity endpoint while setup is open
  useEffect(() => {
    const initial = window.setTimeout(() => void refresh(), 0);
    const interval = window.setInterval(() => void refresh(), 5_000);
    return () => {
      window.clearTimeout(initial);
      window.clearInterval(interval);
    };
  }, [refresh]);
  return { state, refresh };
}

function TailscaleSetup({
  refresh,
  state,
}: {
  readonly refresh: () => Promise<void>;
  readonly state: TailscaleState;
}) {
  const gt = useGT();
  const [busy, setBusy] = useState(false);
  const tailnetName =
    state.nodes
      .find((node) => node.isSelf)
      ?.tailscaleName.split(".")
      .slice(1)
      .join(".") || null;
  return (
    <div className="flex flex-col gap-4 text-white/82">
      <p className="leading-6 text-white/68">{gt`Tailscale lets your computers find each other without exposing Tess to the public internet.`}</p>
      <div className="rounded-2xl border border-white/10 p-4">
        <div className="flex items-center justify-between gap-3">
          <div>
            <div className="text-sm font-medium text-white">
              {state.available ? gt`Connected` : gt`Not connected`}
            </div>
            <div className="mt-1 text-sm text-white/55">
              {tailnetName
                ? gt`Tailnet: ${{ name: tailnetName }}`
                : state.error
                  ? gt`Tailscale status is not available yet.`
                  : gt`Tailscale status is not available yet.`}
            </div>
          </div>
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            onClick={() => {
              setBusy(true);
              void postJson("/api/tess/entity/tailscale/connect", {})
                .then(refresh)
                .finally(() => setBusy(false));
            }}
          >
            {gt`Connect`}
          </Button>
        </div>
      </div>
      <div className="rounded-2xl border border-white/10 p-4">
        <div className="text-sm font-medium text-white">
          {gt`${{ count: state.nodes.length }} Tailscale peers visible`}
        </div>
        <div className="mt-2 flex flex-wrap gap-2">
          {state.nodes.slice(0, 8).map((node) => (
            <span
              key={node.nodeId}
              className="rounded-full border border-white/10 px-2.5 py-1 text-xs text-white/62"
            >
              {node.hostName}
              {node.isSelf ? ` · ${gt`this computer`}` : ""}
            </span>
          ))}
        </div>
      </div>
    </div>
  );
}

function ComputersSetup({
  refresh,
  state,
}: {
  readonly refresh: () => Promise<void>;
  readonly state: TailscaleState;
}) {
  const gt = useGT();
  const [codes, setCodes] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState<string | null>(null);
  const linkedNodeIds = new Set(state.hosts.map((host) => host.tailscaleNodeId).filter(Boolean));
  const candidates = state.nodes.filter((node) => !node.isSelf);
  return (
    <div className="flex flex-col gap-3 text-white/82">
      <p className="leading-6 text-white/68">{gt`Link the computers that already run Tess. Pairing asks for the other computer's pairing code.`}</p>
      {candidates.length === 0 ? (
        <div className="rounded-2xl border border-white/10 p-4 text-white/58">{gt`No other Tailscale machines are visible yet.`}</div>
      ) : (
        candidates.map((node) => {
          const linked = linkedNodeIds.has(node.nodeId);
          return (
            <div key={node.nodeId} className="rounded-2xl border border-white/10 p-4">
              <div className="flex items-center gap-3">
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-medium text-white">{node.hostName}</div>
                  <div className="mt-1 text-sm text-white/55">
                    {node.online ? gt`online` : gt`offline`}
                  </div>
                </div>
                {linked ? (
                  <span className="text-sm text-tess-lake">{gt`Linked`}</span>
                ) : (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={!node.online}
                    onClick={() => {
                      const pairingCode = codes[node.nodeId]?.trim();
                      void postJson("/api/tess/entity/tailscale/pair", {
                        nodeId: node.nodeId,
                        consent: true,
                        ...(pairingCode ? { pairingCode } : {}),
                      })
                        .then(refresh)
                        .catch((error: unknown) =>
                          setNotice(error instanceof Error ? error.message : String(error)),
                        );
                    }}
                  >
                    {gt`Link`}
                  </Button>
                )}
              </div>
              {!linked ? (
                <div className="mt-3">
                  <Input
                    value={codes[node.nodeId] ?? ""}
                    onChange={(event) =>
                      setCodes((current) => ({ ...current, [node.nodeId]: event.target.value }))
                    }
                    placeholder={gt`Pairing code, if asked`}
                  />
                </div>
              ) : null}
            </div>
          );
        })
      )}
      {state.hosts.length > 0 ? (
        <div className="rounded-2xl border border-white/10 p-4">
          <div className="text-sm font-medium text-white">{gt`Already linked`}</div>
          <div className="mt-2 flex flex-wrap gap-2">
            {state.hosts.map((host) => (
              <span
                key={host.hostId}
                className="rounded-full border border-white/10 px-2.5 py-1 text-xs text-white/65"
              >
                {host.label}
              </span>
            ))}
          </div>
        </div>
      ) : null}
      {notice ? <p className="text-sm text-tess-ember">{notice}</p> : null}
    </div>
  );
}

function PermissionsSetup() {
  const gt = useGT();
  const disabled = usePrimarySettings((settings) => settings.tessComputerUseDisabledModes);
  const update = useUpdatePrimarySettings();
  const environmentId = usePrimaryEnvironmentId();
  const canManage = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const apps = usePrimarySettings((settings) => settings.tessComputerUseBlockedApps) ?? [];
  const setMode = (mode: ComputerUseMode, on: boolean) =>
    void update({
      tessComputerUseDisabledModes: on
        ? disabled.filter((value) => value !== mode)
        : [...disabled.filter((value) => value !== mode), mode],
    });
  const modes: ReadonlyArray<{ mode: ComputerUseMode; title: string; detail: string }> = [
    {
      mode: "privateBrowser",
      title: gt`Private browser`,
      detail: gt`Her own browser, separate from your accounts.`,
    },
    { mode: "pairedBrowser", title: gt`Your browser`, detail: gt`Only sites you allow.` },
    {
      mode: "backgroundWorkspace",
      title: gt`Hidden workspace`,
      detail: gt`Apps arranged out of sight.`,
    },
    {
      mode: "delegatedAgent",
      title: gt`Hand off to agents`,
      detail: gt`Real work becomes an agent thread.`,
    },
    { mode: "realScreen", title: gt`Your screen`, detail: gt`Mouse and keyboard. She asks first.` },
  ];
  return (
    <div className="flex flex-col gap-5">
      <DesktopPermissionsSetup />
      {modes.map((item) => (
        <label
          key={item.mode}
          className="flex items-center justify-between gap-4 rounded-2xl border border-white/10 p-4"
        >
          <span>
            <span className="block text-sm font-medium text-white">{item.title}</span>
            <span className="mt-1 block text-sm text-white/55">{item.detail}</span>
          </span>
          <Switch
            disabled={!canManage}
            checked={!disabled.includes(item.mode)}
            onCheckedChange={(on) => setMode(item.mode, on)}
            aria-label={item.title}
          />
        </label>
      ))}
      <section aria-label={gt`Apps Tess never controls`}>
        <h2 className="font-tess-display text-xl text-white">{gt`Apps Tess never controls`}</h2>
        <p className="mt-2 text-sm text-white/55">{gt`Add app names or bundle identifiers that must stay off limits on the connected computer.`}</p>
        <SettingsAppPicker
          apps={apps}
          disabled={!canManage}
          onAdd={(app) => void update({ tessComputerUseBlockedApps: [...apps, app] })}
          onRemove={(app) =>
            void update({ tessComputerUseBlockedApps: apps.filter((value) => value !== app) })
          }
        />
      </section>
    </div>
  );
}

function FinishSetup({ departing }: { readonly departing: boolean }) {
  const gt = useGT();
  return (
    <div className="flex flex-col items-center py-4 text-center">
      <div aria-hidden="true" className={departing ? "tess-intro-orb-depart" : undefined} />
      <h2 className="font-tess-display mt-2 text-3xl text-white">{gt`A little light, wherever you work.`}</h2>
      <p className="mt-3 max-w-md text-sm leading-6 text-white/62">
        {gt`Tess will wait quietly on Home, listen when you allow it, and bring only what needs you to the front.`}
      </p>
    </div>
  );
}

function Awakening({
  onDone,
  linkedCount,
}: {
  readonly onDone: () => void;
  readonly linkedCount: number | null;
}) {
  const gt = useGT();
  const mode = useClientSettings((settings) => settings.interfaceMode);
  const wake = usePrimarySettings((settings) => settings.tessWakeWordEnabled);
  const speak = usePrimarySettings((settings) => settings.tessAutoSpeakResponses);
  const blockedApps = usePrimarySettings((settings) => settings.tessComputerUseBlockedApps);
  const environmentId = usePrimaryEnvironmentId();
  const providers = useEnvironmentProviders();
  const knownProviders = environmentId ? providers.get(environmentId) : undefined;
  const ready = knownProviders
    ? knownProviders.filter((provider) => provider.status === "ready").length
    : null;
  const prepared = Option.getOrNull(usePreparedConnection(environmentId));
  const [awareness, setAwareness] = useState<TessActivityStatusResponse | null>(null);
  const done = useStableCallback(onDone);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads saved awareness for the final ceremony and owns its departure timer
  useEffect(() => {
    let active = true;
    if (prepared)
      void getTessRuntimeActivity(prepared)
        .then((next) => {
          if (active) setAwareness(next);
        })
        .catch(() => undefined);
    const timer = window.setTimeout(done, 5600);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [prepared, done]);
  const words = [
    mode === "simple" ? gt`Simple mode` : gt`Dev mode`,
    wake ? gt`Wake word on` : gt`Wake word off`,
    speak ? gt`Spoken replies on` : gt`Spoken replies off`,
    gt`${{ count: blockedApps.length }} apps off limits`,
    ready === null ? null : gt`${{ count: ready }} agents ready`,
    linkedCount === null ? null : gt`${{ count: linkedCount }} computers linked`,
    awareness ? (awareness.status.settings.enabled ? gt`Awareness on` : gt`Awareness off`) : null,
    awareness
      ? gt`${{ count: awareness.status.settings.excludedApps.length }} apps never recorded`
      : null,
  ].filter((word) => word !== null);
  return (
    <div className="absolute inset-0 overflow-hidden bg-black text-white">
      <div className="absolute inset-x-0 top-12 px-6 text-center" aria-live="polite">
        <h1 className="font-tess-display text-3xl sm:text-5xl">{gt`Your choices. Her first light.`}</h1>
        <p className="mt-3 text-sm text-white/55">{gt`I'll meet you on Home.`}</p>
      </div>
      <div
        aria-hidden="true"
        className="tess-awakening-halo absolute left-1/2 top-1/2 aspect-square w-[min(58vmin,460px)] rounded-full"
      />
      <div className="tess-awakening-orb absolute left-1/2 top-1/2">
        <TessOrb phase="thinking" needsYou={false} level={0.2} size={280} />
      </div>
      <div className="pointer-events-none absolute inset-0" aria-hidden="true">
        {words.map((word, index) => (
          <span
            key={word}
            className="tess-awakening-word font-tess-display absolute left-1/2 top-1/2 w-56 text-center text-xl text-white/84 sm:text-2xl"
            style={
              {
                "--word-x": `${Math.cos((index * Math.PI * 2) / words.length) * 34}vw`,
                "--word-y": `${Math.sin((index * Math.PI * 2) / words.length) * 25}vh`,
                "--word-mid-x": `${Math.cos((index * Math.PI * 2) / words.length) * 11 + (index % 2 === 0 ? 5 : -5)}vw`,
                "--word-mid-y": `${Math.sin((index * Math.PI * 2) / words.length) * 8 - 3}vh`,
                "--word-delay": `${0.25 + index * 0.35}s`,
              } as React.CSSProperties
            }
          >
            {word}
          </span>
        ))}
      </div>
      <div
        aria-hidden="true"
        className="absolute inset-x-5 bottom-20 flex flex-wrap justify-center gap-3 text-sm text-white/65 motion-safe:hidden"
      >
        {words.map((word) => (
          <span key={word}>{word}</span>
        ))}
      </div>
      <ul className="sr-only">
        {words.map((word) => (
          <li key={word}>{word}</li>
        ))}
      </ul>
      <div className="absolute bottom-5 right-5">
        <Button variant="ghost" onClick={done}>{gt`Skip`}</Button>
      </div>
    </div>
  );
}

export function TessPrologue({ onDone }: { readonly onDone: () => void }) {
  const audioRef = useRef<IntroAmbientAudio | null>(null);
  const timeoutRef = useRef<number[]>([]);
  const doneRef = useRef(false);
  const [started, setStarted] = useState(false);
  const [soundOn, setSoundOn] = useState(true);
  const [stepIndex, setStepIndex] = useState<number | null>(null);
  const [closing, setClosing] = useState(false);
  const [awakening, setAwakening] = useState(false);
  const startedRef = useRef(false);
  const tailscale = useTailscaleState();
  const gt = useGT();

  const finish = () => {
    if (doneRef.current) return;
    doneRef.current = true;
    markTessPrologueSeen();
    writeTessPrologueStep(null);
    void completeOnboarding().catch(() => undefined);
    audioRef.current?.stop();
    setClosing(true);
    timeoutRef.current.push(window.setTimeout(onDone, 520));
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases owned audio and departure timers on unmount
  useEffect(() => {
    const timeouts = timeoutRef.current;
    const visibility = () => audioRef.current?.visibility(document.hidden);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      document.removeEventListener("visibilitychange", visibility);
      audioRef.current?.stop();
      timeouts.forEach(window.clearTimeout);
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- remembers an unfinished setup step for the set-up-later path
  useEffect(() => {
    if (stepIndex !== null) writeTessPrologueStep(stepIndex);
  }, [stepIndex]);

  const enterSetup = () => {
    audioRef.current?.stop();
    setStepIndex(readTessPrologueStep());
  };
  const begin = () => {
    if (startedRef.current) return;
    startedRef.current = true;
    const audio = new IntroAmbientAudio();
    audioRef.current = audio;
    try {
      audio.start(soundOn);
    } catch {
      audio.stop();
    }
    setStarted(true);
  };
  const clock = () => audioRef.current?.time() ?? null;

  const step = stepIndex === null ? null : (SETUP_STEPS[stepIndex] ?? null);
  const nextStep = () => {
    if (stepIndex === null) return;
    if (stepIndex >= SETUP_STEPS.length - 1) {
      setAwakening(true);
    } else setStepIndex(stepIndex + 1);
  };

  return (
    <div
      className={cn(
        "fixed inset-0 z-[100] bg-black transition-opacity duration-500",
        closing && "opacity-0",
      )}
    >
      {awakening ? (
        <Awakening
          onDone={finish}
          linkedCount={tailscale.state.available ? tailscale.state.hosts.length : null}
        />
      ) : step === null ? (
        <CinematicIntro
          clock={clock}
          soundOn={soundOn}
          started={started}
          onToggleSound={() => {
            const next = !soundOn;
            setSoundOn(next);
            audioRef.current?.setEnabled(next);
          }}
          onBegin={begin}
          onSkip={enterSetup}
          onLater={finish}
          onComplete={enterSetup}
        />
      ) : (
        <StepShell
          step={step}
          index={stepIndex ?? 0}
          onBack={() => setStepIndex(Math.max(0, (stepIndex ?? 0) - 1))}
          onSkip={finish}
          onNext={nextStep}
          nextLabel={step.id === "finish" ? gt`Let's begin` : gt`Continue`}
        >
          {step.id === "you" ? <YouSetup /> : null}
          {step.id === "privacy" ? <PrivacySetup /> : null}
          {step.id === "voice-download" ? <VoiceDownloadSetup /> : null}
          {step.id === "voice" ? <VoiceSetup /> : null}
          {step.id === "providers" ? <ProvidersSetup /> : null}
          {step.id === "tailscale" ? (
            <TailscaleSetup state={tailscale.state} refresh={tailscale.refresh} />
          ) : null}
          {step.id === "computers" ? (
            <ComputersSetup state={tailscale.state} refresh={tailscale.refresh} />
          ) : null}
          {step.id === "permissions" ? <PermissionsSetup /> : null}
          {step.id === "finish" ? <FinishSetup departing={false} /> : null}
        </StepShell>
      )}
    </div>
  );
}
