import { useEffect, useLayoutEffect, useRef, useState } from "react";

import type { TessHudPhase } from "../../speech/tessVoiceState";
import { cn } from "~/lib/utils";

import { TessMark } from "../TessMark";

const VERTEX_SOURCE = `#version 300 es
void main() {
  vec2 position = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  gl_Position = vec4(position * 2.0 - 1.0, 0.0, 1.0);
}
`;

const FRAGMENT_SOURCE = `#version 300 es
precision highp float;

uniform vec2 u_res;
uniform float u_time;
uniform float u_level;
uniform float u_idle;
uniform float u_standby;
uniform float u_listening;
uniform float u_thinking;
uniform float u_speaking;
uniform float u_muted;
uniform float u_needs;

out vec4 outColor;

float hash(float n) {
  return fract(sin(n * 127.1) * 43758.5453123);
}

float noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float a = hash(i.x + i.y * 57.0);
  float b = hash(i.x + 1.0 + i.y * 57.0);
  float c = hash(i.x + (i.y + 1.0) * 57.0);
  float d = hash(i.x + 1.0 + (i.y + 1.0) * 57.0);
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}


void main() {
  vec2 uv = (gl_FragCoord.xy * 2.0 - u_res) / min(u_res.x, u_res.y);
  vec2 p = vec2(uv.x, uv.y - 0.12);
  float r = length(p);
  float angle = atan(p.y, p.x);

  float breathe = 0.94 + 0.06 * sin(u_time * 0.72) * max(u_idle + u_standby, 0.25);
  float pulse = u_speaking * (0.55 + 0.45 * sin(u_time * 7.0));
  float heartbeat = pow(0.5 + 0.5 * sin(u_time * 3.2), 5.0);
  float rippleEnergy = u_listening * (0.18 + u_level * 1.15);
  float swirlSpeed = 0.12 + u_thinking * 0.72 + rippleEnergy * 0.22;

  vec2 swirl = vec2(cos(angle + u_time * swirlSpeed), sin(angle + u_time * swirlSpeed));
  float currentNoise = noise(p * 2.1 + swirl * 0.34 + vec2(0.0, -u_time * (0.06 + u_thinking * 0.24)));
  float ribbons = 0.5 + 0.5 * sin(angle * 3.0 + r * 8.0 - u_time * (0.34 + u_thinking * 0.9));
  float filaments = smoothstep(0.34, 0.92, ribbons * 0.68 + currentNoise * 0.32);
  float innerFalloff = exp(-r * r * 5.0);
  float core = exp(-r * r * 11.0) * breathe;
  float body = exp(-r * r * 3.8);
  float bloom = exp(-r * r * 1.35);
  float rim = exp(-abs(r - 0.5) * 5.5) * (0.16 + u_listening * 0.55 + u_standby * 0.1);

  float braid = 0.0;
  float verticalMask = (1.0 - smoothstep(0.18, 0.62, abs(p.y))) * (1.0 - smoothstep(0.24, 0.58, abs(p.x)));
  float spin = u_time * (0.1 + u_thinking * 0.1 + pulse * 0.04);
  float spinCos = cos(spin);
  float spinSin = sin(spin);
  vec2 braidSpace = vec2(
    p.x * spinCos - p.y * spinSin,
    p.x * spinSin + p.y * spinCos
  );
  for (int strand = 0; strand < 3; strand++) {
    float phase = float(strand) * 2.094 + u_time * 0.22;
    float strandX = 0.15 * sin(braidSpace.y * 6.2 + phase) + 0.022 * sin(u_time * 0.6 + phase);
    float strandDistance = abs(braidSpace.x - strandX);
    float depth = 0.62 + 0.38 * cos(braidSpace.y * 6.2 + phase);
    braid += exp(-strandDistance * strandDistance * (680.0 + depth * 420.0)) * verticalMask * depth;
  }
  braid *= 0.65 + 0.35 * sin(p.y * 9.0 - u_time * 1.2);

  vec3 amber = vec3(1.0, 0.48, 0.12);
  vec3 gold = vec3(1.0, 0.78, 0.34);
  vec3 teal = vec3(0.08, 0.72, 0.76);
  vec3 medic = vec3(1.0, 0.12, 0.07);

  vec3 light = vec3(0.0);
  light += gold * core * (0.24 + pulse * 0.16);
  light += amber * body * 0.2;
  light += teal * body * 0.045;
  light += amber * innerFalloff * (0.11 + filaments * 0.15 + pulse * 0.1);
  light += gold * filaments * innerFalloff * 0.12;
  light += teal * rim * (0.24 + rippleEnergy * 0.42);
  light += teal * braid * innerFalloff * (0.48 + u_thinking * 0.18);
  light += gold * braid * innerFalloff * 0.34;
  light += medic * u_needs * (rim * (0.36 + heartbeat * 0.7) + bloom * 0.08);

  float alpha = clamp(core * 0.38 + body * 0.17 + bloom * 0.15 + braid * innerFalloff * 0.3, 0.0, 0.78);
  vec3 color = light * (0.82 + bloom * 0.35);
  color += mix(amber, teal, 0.58) * bloom * 0.085;
  alpha += bloom * 0.08;
  float orbWindow = 1.0 - smoothstep(0.64, 0.82, r);
  color *= orbWindow;
  alpha *= orbWindow;

  float waterY = uv.y + 0.66;
  float waterNoise = noise(vec2(uv.x * 12.0 + u_time * 0.22, uv.y * 15.0 - u_time * 0.72));
  float sway = (waterNoise - 0.5) * (0.065 + rippleEnergy * 0.05) + sin(uv.y * 13.0 + u_time * 0.55) * 0.014;
  float streakX = uv.x + sway;
  float vertical = exp(-abs(waterY) * 2.35) * (1.0 - smoothstep(0.08, 0.52, abs(waterY)));
  float lateral = exp(-streakX * streakX * 24.0);
  float broken = 0.72 + 0.28 * noise(vec2(uv.x * 10.0, uv.y * 19.0 - u_time * 0.8));
  float reflection = vertical * lateral * broken * (1.0 - smoothstep(-0.55, -0.34, uv.y));
  reflection *= (1.0 - smoothstep(0.72, 0.9, abs(uv.x))) * (1.0 - smoothstep(0.82, 0.96, abs(uv.y)));
  vec3 reflectionColor = amber * reflection * 0.3 + teal * reflection * waterNoise * 0.12 + medic * reflection * u_needs * 0.1;
  color += reflectionColor;
  alpha = max(alpha, reflection * 0.3);

  float gray = dot(color, vec3(0.299, 0.587, 0.114));
  color = mix(color, vec3(gray) * vec3(0.52, 0.66, 0.7), u_muted * 0.78);
  color *= 1.0 - u_muted * 0.55;
  alpha *= 1.0 - u_muted * 0.38;

  float dither = hash(dot(gl_FragCoord.xy, vec2(0.7548776662, 0.569840291))) - 0.5;
  alpha = clamp(alpha + dither / 255.0 * smoothstep(0.0, 0.025, alpha), 0.0, 1.0);
  outColor = vec4(max(color * alpha, vec3(0.0)), alpha);
}
`;

type PhaseWeights = Record<TessHudPhase, number>;

const ZERO_WEIGHTS: PhaseWeights = {
  idle: 0,
  standby: 0,
  listening: 0,
  thinking: 0,
  speaking: 0,
  muted: 0,
};

function compileShader(gl: WebGL2RenderingContext, type: number, source: string) {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

function phaseClass(phase: TessHudPhase): string {
  return `tess-orb-fallback-${phase}`;
}

export function TessOrb({
  phase,
  needsYou,
  level,
  levelRef,
  size = 320,
  className,
}: {
  readonly phase: TessHudPhase;
  readonly needsYou: boolean;
  readonly level?: number;
  readonly levelRef?: { readonly current: number } | undefined;
  readonly size?: number;
  readonly className?: string;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const latestRef = useRef({ phase, needsYou, level, levelRef });
  const [webglFailed, setWebglFailed] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes latest uniforms to the imperative WebGL frame loop
  useLayoutEffect(() => {
    latestRef.current = { phase, needsYou, level, levelRef };
  }, [level, levelRef, needsYou, phase]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- owns the WebGL render loop, visibility pause, resize and reduced-motion static frame
  useEffect(() => {
    if (webglFailed) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const gl = canvas.getContext("webgl2", {
      alpha: true,
      antialias: true,
      depth: false,
      stencil: false,
      premultipliedAlpha: true,
      preserveDrawingBuffer: false,
    });
    if (!gl) {
      setWebglFailed(true);
      return;
    }
    const vertex = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SOURCE);
    const fragment = compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SOURCE);
    const program = gl.createProgram();
    if (!vertex || !fragment || !program) {
      setWebglFailed(true);
      return;
    }
    gl.attachShader(program, vertex);
    gl.attachShader(program, fragment);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      setWebglFailed(true);
      return;
    }
    const activateProgram = gl.useProgram.bind(gl);
    activateProgram(program);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.clearColor(0, 0, 0, 0);

    const uniforms = {
      res: gl.getUniformLocation(program, "u_res"),
      time: gl.getUniformLocation(program, "u_time"),
      level: gl.getUniformLocation(program, "u_level"),
      idle: gl.getUniformLocation(program, "u_idle"),
      standby: gl.getUniformLocation(program, "u_standby"),
      listening: gl.getUniformLocation(program, "u_listening"),
      thinking: gl.getUniformLocation(program, "u_thinking"),
      speaking: gl.getUniformLocation(program, "u_speaking"),
      muted: gl.getUniformLocation(program, "u_muted"),
      needs: gl.getUniformLocation(program, "u_needs"),
    };
    const initial = latestRef.current;
    const weights: PhaseWeights = { ...ZERO_WEIGHTS, [initial.phase]: 1 };
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const startedAt = performance.now();
    let frame = 0;
    let visible = true;
    let pageVisible = !document.hidden;
    let disposed = false;
    let smoothLevel = initial.levelRef?.current ?? initial.level ?? 0;
    let smoothNeeds = initial.needsYou ? 1 : 0;
    let lastRenderAt = 0;

    const render = (now = performance.now()) => {
      if (disposed) return;
      frame = 0;
      const latest = latestRef.current;
      const active = latest.phase === "listening" || latest.phase === "speaking";
      const frameInterval = active ? 1000 / 60 : 1000 / 30;
      if (now - lastRenderAt < frameInterval - 1) {
        if (visible && pageVisible && !reducedMotion) frame = requestAnimationFrame(render);
        return;
      }
      lastRenderAt = now;
      const dpr = Math.min(window.devicePixelRatio || 1, 2) * 0.5;
      const width = Math.max(1, Math.floor(canvas.clientWidth * dpr));
      const height = Math.max(1, Math.floor(canvas.clientHeight * dpr));
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
        gl.viewport(0, 0, width, height);
      }
      for (const key of Object.keys(weights) as TessHudPhase[]) {
        const target = key === latest.phase ? 1 : 0;
        weights[key] += (target - weights[key]) * (reducedMotion ? 1 : 0.075);
      }
      const targetLevel = latest.levelRef?.current ?? latest.level ?? 0;
      smoothLevel += (targetLevel - smoothLevel) * 0.22;
      smoothNeeds += ((latest.needsYou ? 1 : 0) - smoothNeeds) * 0.06;
      const elapsed = reducedMotion ? 4.2 : (performance.now() - startedAt) / 1000;
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.uniform2f(uniforms.res, width, height);
      gl.uniform1f(uniforms.time, elapsed);
      gl.uniform1f(uniforms.level, smoothLevel);
      gl.uniform1f(uniforms.idle, weights.idle);
      gl.uniform1f(uniforms.standby, weights.standby);
      gl.uniform1f(uniforms.listening, weights.listening);
      gl.uniform1f(uniforms.thinking, weights.thinking);
      gl.uniform1f(uniforms.speaking, weights.speaking);
      gl.uniform1f(uniforms.muted, weights.muted);
      gl.uniform1f(uniforms.needs, smoothNeeds);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      if (!reducedMotion && visible && pageVisible) {
        frame = requestAnimationFrame(render);
      }
    };

    const ensureRunning = () => {
      if (!disposed && frame === 0 && visible && pageVisible && !reducedMotion) {
        frame = requestAnimationFrame(render);
      }
    };
    const pause = () => {
      if (frame !== 0) cancelAnimationFrame(frame);
      frame = 0;
    };
    const observer = new IntersectionObserver((entries) => {
      visible = entries[0]?.isIntersecting ?? true;
      if (visible) ensureRunning();
      else pause();
    });
    observer.observe(canvas);
    const onVisibility = () => {
      pageVisible = !document.hidden;
      if (pageVisible) ensureRunning();
      else pause();
    };
    document.addEventListener("visibilitychange", onVisibility);
    render();

    return () => {
      disposed = true;
      pause();
      observer.disconnect();
      document.removeEventListener("visibilitychange", onVisibility);
      gl.deleteProgram(program);
      gl.deleteShader(vertex);
      gl.deleteShader(fragment);
    };
  }, [webglFailed]);

  if (webglFailed) {
    return (
      <div
        aria-hidden
        className={cn(
          "tess-orb-fallback",
          phaseClass(phase),
          needsYou && "tess-orb-needs",
          className,
        )}
        style={{ width: size, height: size }}
      />
    );
  }

  return (
    <span
      aria-hidden
      className="relative inline-flex shrink-0"
      style={{ width: size, height: size }}
    >
      <canvas
        ref={canvasRef}
        className={cn("tess-orb-canvas", className)}
        style={{ width: size, height: size }}
      />
    </span>
  );
}

export function TessOrbMini({
  phase = "idle",
  needsYou = false,
  size = 18,
  className,
}: {
  readonly phase?: TessHudPhase;
  readonly needsYou?: boolean;
  readonly size?: number;
  readonly className?: string;
}) {
  return (
    <span
      aria-hidden
      className={cn(
        "tess-orb-mini",
        `tess-orb-mini-${phase}`,
        needsYou && "tess-orb-mini-needs",
        className,
      )}
      style={{ width: size, height: size }}
    >
      <TessMark
        size={Math.max(10, size * 0.78)}
        state={
          needsYou
            ? "needs"
            : phase === "thinking" || phase === "speaking" || phase === "listening"
              ? "working"
              : "idle"
        }
        className="absolute inset-0 m-auto opacity-90"
      />
    </span>
  );
}
