import { cn } from "~/lib/utils";

// Voice-loop states mirror apps/web/src/speech/tessVoiceState.ts; interrupted = BARGE_IN.
export type TessMarkState =
  | "idle"
  | "working"
  | "needs"
  | "listening"
  | "addressed"
  | "thinking"
  | "speaking"
  | "interrupted"
  | "muted";

/**
 * Small rendering of the Home orb: gold/teal mass with two hairline interlaced orbits,
 * one behind, one in front. Pure CSS gradients plus vector strokes — no WebGL.
 */
export function TessMark({
  size = 20,
  state = "idle",
  className,
  drawIn = false,
}: {
  readonly size?: number | string;
  readonly state?: TessMarkState;
  readonly className?: string;
  readonly drawIn?: boolean;
}) {
  const numericSize = typeof size === "number" ? size : Number.parseFloat(String(size));
  const small = Number.isFinite(numericSize) && numericSize <= 20;
  return (
    <span
      aria-hidden
      className={cn(
        "tess-mark",
        `tess-mark-${state}`,
        drawIn && "tess-mark-enter",
        className,
      )}
      style={{ width: size, height: size }}
    >
      <svg className="tess-mark-orbit tess-mark-orbit-back" viewBox="0 0 100 100" aria-hidden>
        <defs>
          <linearGradient id="tess-orbit-grad-a" x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" className="tess-stop-1" />
            <stop offset="55%" className="tess-stop-2" />
            <stop offset="100%" className="tess-stop-3" />
          </linearGradient>
        </defs>
        <g className="tess-mark-orbit-spin-a">
          <ellipse
            cx="50"
            cy="50"
            rx="47"
            ry="19"
            fill="none"
            stroke="url(#tess-orbit-grad-a)"
            strokeWidth="3.2"
            strokeOpacity="0.28"
            transform="rotate(-24 50 50)"
            className="tess-mark-filament-glow"
          />
          <ellipse
            cx="50"
            cy="50"
            rx="47"
            ry="19"
            fill="none"
            stroke="url(#tess-orbit-grad-a)"
            strokeWidth="1.05"
            transform="rotate(-24 50 50)"
          />
        </g>
      </svg>
      <span className="tess-mark-halo" />
      <span className="tess-mark-wisp tess-mark-wisp-gold" />
      <span className="tess-mark-wisp tess-mark-wisp-teal" />
      <span className="tess-mark-wisp tess-mark-wisp-violet" />
      <span className="tess-mark-mass" />
      <span className="tess-mark-glass" />
      <span className="tess-mark-caustic" />
      <span className="tess-mark-core" />
      {small ? null : (
        <>
          <span className="tess-mark-shimmer tess-mark-shimmer-a" />
          <span className="tess-mark-shimmer tess-mark-shimmer-b" />
        </>
      )}
      {small ? null : (
        <svg className="tess-mark-orbit tess-mark-orbit-mid" viewBox="0 0 100 100" aria-hidden>
          <defs>
            <linearGradient id="tess-orbit-grad-c" x1="100%" y1="0%" x2="0%" y2="100%">
              <stop offset="0%" className="tess-stop-4" />
              <stop offset="60%" className="tess-stop-5" />
              <stop offset="100%" className="tess-stop-6" />
            </linearGradient>
          </defs>
          <g className="tess-mark-orbit-spin-c">
            <ellipse
              cx="50"
              cy="50"
              rx="45"
              ry="26"
              fill="none"
              stroke="url(#tess-orbit-grad-c)"
              strokeWidth="2.4"
              strokeOpacity="0.22"
              transform="rotate(38 50 50)"
              className="tess-mark-filament-glow"
            />
            <ellipse
              cx="50"
              cy="50"
              rx="45"
              ry="26"
              fill="none"
              stroke="url(#tess-orbit-grad-c)"
              strokeWidth="0.8"
              transform="rotate(38 50 50)"
            />
          </g>
        </svg>
      )}
      <svg className="tess-mark-orbit tess-mark-orbit-front" viewBox="0 0 100 100" aria-hidden>
        <defs>
          <linearGradient id="tess-orbit-grad-b" x1="0%" y1="100%" x2="100%" y2="0%">
            <stop offset="0%" className="tess-stop-7" />
            <stop offset="50%" className="tess-stop-8" />
            <stop offset="100%" className="tess-stop-9" />
          </linearGradient>
        </defs>
        <g className="tess-mark-orbit-spin-b">
          <ellipse
            cx="50"
            cy="50"
            rx="48"
            ry="15"
            fill="none"
            stroke="url(#tess-orbit-grad-b)"
            strokeWidth="2.8"
            strokeOpacity="0.3"
            transform="rotate(18 50 50)"
            className="tess-mark-filament-glow"
          />
          <ellipse
            cx="50"
            cy="50"
            rx="48"
            ry="15"
            fill="none"
            stroke="url(#tess-orbit-grad-b)"
            strokeWidth="0.95"
            transform="rotate(18 50 50)"
          />
        </g>
      </svg>
      {state === "needs" ? <span className="tess-mark-ember" /> : null}
      {state === "muted" ? <span className="tess-mark-slash" /> : null}
    </span>
  );
}
