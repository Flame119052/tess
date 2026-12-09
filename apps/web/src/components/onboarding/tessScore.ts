// The intro film's score: timeline, synthesis graph, offline WAV export, and the prologue
// progress markers. Kept out of TessPrologue.tsx so the component file stays fast-refresh clean.
const PROLOGUE_SEEN_KEY = "tess:prologue-seen";
export function markTessPrologueSeen() {
  try {
    window.localStorage.setItem(PROLOGUE_SEEN_KEY, "1");
  } catch {
    // Private windows can refuse storage; the intro simply shows again.
  }
}

export function hasSeenTessPrologue(): boolean {
  try {
    return window.localStorage.getItem(PROLOGUE_SEEN_KEY) === "1";
  } catch {
    return true;
  }
}

export const TESS_SCORE_TIMELINE = {
  cuts: [0, 4, 8, 12, 16, 21, 26, 32, 33, 34.5],
  scenes: [0, 1, 2, 3, 4, 5, 6, 10, 8, 9],
  boom: 32,
  silence: 33,
  birth: 34.5,
  end: 40,
} as const;

export const SCORE_BEATS = [
  ...Array.from({ length: 8 }, (_, i) => i),
  ...Array.from({ length: 16 }, (_, i) => 8 + i * 0.5),
  ...Array.from({ length: 16 }, (_, i) => 16 + i * 0.5),
  ...Array.from({ length: 32 }, (_, i) => 24 + i * 0.25),
  32,
  34.5,
];

export function scoreFrame(seconds: number) {
  let cut = 0;
  for (let i = 1; i < TESS_SCORE_TIMELINE.cuts.length; i++) {
    if (seconds >= TESS_SCORE_TIMELINE.cuts[i]!) cut = i;
  }
  let beat = 0;
  for (const hit of SCORE_BEATS) {
    if (hit > seconds) break;
    beat = hit;
  }
  const start = TESS_SCORE_TIMELINE.cuts[cut]!;
  const end = TESS_SCORE_TIMELINE.cuts[cut + 1] ?? TESS_SCORE_TIMELINE.end;
  return {
    scene: TESS_SCORE_TIMELINE.scenes[cut]!,
    progress: Math.min(1, Math.max(0, (seconds - start) / (end - start))),
    pulse: Math.exp(-(seconds - beat) * 12),
    energy: Math.min(1, seconds / 32),
    silent: seconds >= TESS_SCORE_TIMELINE.silence && seconds < TESS_SCORE_TIMELINE.birth,
  };
}

export function scheduleTessScore(context: BaseAudioContext, output: AudioNode, start: number) {
  const input = context.createGain();
  const compressor = context.createDynamicsCompressor();
  compressor.threshold.value = -16;
  compressor.ratio.value = 6;
  const gate = context.createGain();
  gate.gain.setValueAtTime(0.65, start);
  // The final gate is after reverb and compression: even their tails stop here.
  gate.gain.setValueAtTime(0, start + TESS_SCORE_TIMELINE.silence);
  gate.gain.setValueAtTime(0.65, start + TESS_SCORE_TIMELINE.birth);
  gate.gain.setValueAtTime(0, start + TESS_SCORE_TIMELINE.end);
  input.connect(compressor);
  compressor.connect(gate);
  gate.connect(output);
  const reverb = context.createConvolver();
  const impulse = context.createBuffer(1, Math.ceil(context.sampleRate * 1.1), context.sampleRate);
  let seed = 137;
  const random = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return (seed / 4294967296) * 2 - 1;
  };
  const impulseData = impulse.getChannelData(0);
  for (let i = 0; i < impulseData.length; i++) {
    impulseData[i] = random() * Math.pow(1 - i / impulseData.length, 3) * 0.35;
  }
  reverb.buffer = impulse;
  const wet = context.createGain();
  wet.gain.value = 0.25;
  input.connect(reverb);
  reverb.connect(wet);
  wet.connect(compressor);
  const noise = context.createBuffer(1, context.sampleRate, context.sampleRate);
  const noiseData = noise.getChannelData(0);
  for (let i = 0; i < noiseData.length; i++) noiseData[i] = random();
  const sources = new Set<AudioScheduledSourceNode>();
  const track = (source: AudioScheduledSourceNode) => {
    sources.add(source);
    source.onended = () => {
      source.disconnect();
      sources.delete(source);
    };
  };
  const tone = (
    frequency: number,
    at: number,
    duration: number,
    level: number,
    endFrequency = frequency,
    type: OscillatorType = "sine",
  ) => {
    const source = context.createOscillator();
    const gain = context.createGain();
    source.type = type;
    source.frequency.setValueAtTime(frequency, start + at);
    source.frequency.exponentialRampToValueAtTime(endFrequency, start + at + duration);
    gain.gain.setValueAtTime(0, start + at);
    gain.gain.linearRampToValueAtTime(level, start + at + Math.min(0.025, duration * 0.1));
    gain.gain.exponentialRampToValueAtTime(0.0001, start + at + duration);
    source.connect(gain);
    gain.connect(input);
    source.start(start + at);
    source.stop(start + at + duration);
    track(source);
  };
  const rush = (at: number, duration: number, level: number, rising: boolean) => {
    const source = context.createBufferSource();
    source.buffer = noise;
    source.loop = true;
    const filter = context.createBiquadFilter();
    filter.type = "bandpass";
    filter.Q.value = 0.7;
    filter.frequency.setValueAtTime(rising ? 180 : 2200, start + at);
    filter.frequency.exponentialRampToValueAtTime(rising ? 6500 : 120, start + at + duration);
    const gain = context.createGain();
    gain.gain.setValueAtTime(rising ? 0 : level, start + at);
    gain.gain.linearRampToValueAtTime(rising ? level : 0, start + at + duration);
    source.connect(filter);
    filter.connect(gain);
    gain.connect(input);
    source.start(start + at);
    source.stop(start + at + duration);
    track(source);
  };
  for (const at of [0, 8, 16, 24]) {
    // Sustained sub-bass swells underneath the increasingly dense percussion.
    const source = context.createOscillator();
    const gain = context.createGain();
    source.frequency.value = at < 16 ? 36.71 : 49;
    gain.gain.setValueAtTime(0, start + at);
    gain.gain.linearRampToValueAtTime(0.18 + at * 0.004, start + at + 6);
    gain.gain.linearRampToValueAtTime(0, start + at + 8);
    source.connect(gain);
    gain.connect(input);
    source.start(start + at);
    source.stop(start + at + 8);
    track(source);
    rush(at + 4, 4, 0.055 + at * 0.002, true);
  }
  for (const [index, at] of SCORE_BEATS.entries()) {
    if (at >= 32) continue;
    tone(130, at, 0.2, 0.04 + at * 0.004, 42);
    if (at >= 16) rush(at, 0.07, 0.045, false);
    if (index % 4 === 0)
      tone([146.83, 196, 220, 293.66][(index % 16) / 4]!, at, 1.4, 0.05, undefined, "triangle");
  }
  for (const at of TESS_SCORE_TIMELINE.cuts.slice(1, 7)) tone(392, at, 0.7, 0.08);
  tone(68, 32, 1, 0.8, 23);
  tone(98, 32, 0.9, 0.3, 49, "triangle");
  rush(32, 1, 0.65, false);
  tone(523.25, 34.5, 4.8, 0.11);
  return () => {
    for (const source of sources) {
      source.onended = null;
      try {
        source.stop();
      } catch {
        /* Sources can end between cleanup and this call. */
      }
      source.disconnect();
    }
    sources.clear();
    input.disconnect();
    reverb.disconnect();
    wet.disconnect();
    compressor.disconnect();
    gate.disconnect();
  };
}

// The offline export uses the identical graph and timeline, never a product audio asset.
export async function renderTessScoreWav(): Promise<Blob> {
  if (!import.meta.env.DEV) throw new Error("Score export is available only in development.");
  const sampleRate = 44100;
  const context = new OfflineAudioContext(1, sampleRate * TESS_SCORE_TIMELINE.end, sampleRate);
  const dispose = scheduleTessScore(context, context.destination, 0);
  const buffer = await context.startRendering().finally(dispose);
  const samples = buffer.getChannelData(0);
  const wav = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(wav);
  const label = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i));
  };
  label(0, "RIFF");
  view.setUint32(4, 36 + samples.length * 2, true);
  label(8, "WAVE");
  label(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  label(36, "data");
  view.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++)
    view.setInt16(44 + i * 2, Math.round(Math.max(-1, Math.min(1, samples[i]!)) * 32767), true);
  return new Blob([wav], { type: "audio/wav" });
}
