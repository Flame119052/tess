import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import { learnWakeAliases, scoreWakeSamples } from "@t3tools/shared/wakeWord";
import { T, useGT, Var } from "gt-react";
import { MicIcon, XIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { useMergedSettings, useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { useStableCallback } from "../../hooks/useStableCallback";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";
import {
  computeSpeechGate,
  setTessCalibrating,
  tessSpeechGate,
  tessTranscriptionOptions,
} from "../../speech/tessVoiceProfile";
import {
  startUtteranceCapture,
  transcribeUtterance,
  type UtteranceCaptureHandle,
} from "../../speech/wakeWordListener";
import { useEnvironment } from "../../state/environments";
import { VoiceWaveform } from "../chat/VoiceInputPill";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { SettingsRow } from "./settingsLayout";

const NOISE_MS = 3_000;
const SAMPLE_TARGET = 5;
const SAMPLE_TIMEOUT_MS = 45_000;

type Result = {
  readonly gate: number;
  readonly heard: readonly string[];
  readonly aliases: readonly string[];
};

type Phase =
  | { readonly kind: "idle" }
  | { readonly kind: "quiet" }
  | { readonly kind: "samples"; readonly heard: readonly string[] }
  | { readonly kind: "done"; readonly result: Result }
  | { readonly kind: "failed"; readonly message: string };

/** Learns this person's mic gate (and optionally how STT spells their "Tess") from a short run. */
export function TessVoiceCalibrationRow({
  prepared,
}: {
  readonly prepared: PreparedConnection | null;
}) {
  const gt = useGT();
  const tessEnvironment = useEnvironment(prepared?.environmentId ?? null);
  const settings = useMergedSettings(
    tessEnvironment?.serverConfig?.settings ?? DEFAULT_SERVER_SETTINGS,
  );
  const updateTessSettings = useUpdateEnvironmentSettings(prepared?.environmentId ?? null);
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const [level, setLevel] = useState(0);
  const [acceptSpellings, setAcceptSpellings] = useState(false);
  const runRef = useRef<{ capture: UtteranceCaptureHandle | null; abort: AbortController } | null>(
    null,
  );

  const stopRun = useStableCallback(() => {
    const run = runRef.current;
    runRef.current = null;
    run?.abort.abort();
    run?.capture?.stop();
    setTessCalibrating(false);
    setLevel(0);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases the microphone if settings closes mid-calibration
  useEffect(() => stopRun, [stopRun]);

  const start = useStableCallback(async () => {
    if (!prepared) return;
    stopRun();
    const abort = new AbortController();
    const run: { capture: UtteranceCaptureHandle | null; abort: AbortController } = {
      capture: null,
      abort,
    };
    runRef.current = run;
    setTessCalibrating(true);
    setAcceptSpellings(false);
    setPhase({ kind: "quiet" });

    const noiseLevels: number[] = [];
    const speechPeaks: number[] = [];
    const heard: string[] = [];
    let listening = false;
    let provisionalGate = Number.POSITIVE_INFINITY;
    let pending = 0;

    const finish = () => {
      if (runRef.current !== run) return;
      stopRun();
      if (heard.length === 0) {
        setPhase({
          kind: "failed",
          message: gt`Tess didn't hear any speech. Try again closer to the mic.`,
        });
        return;
      }
      setPhase({
        kind: "done",
        result: {
          gate: computeSpeechGate({ noiseLevels, speechPeaks }),
          heard,
          aliases: learnWakeAliases(heard),
        },
      });
    };

    const options = tessTranscriptionOptions(settings);
    try {
      run.capture = await startUtteranceCapture({
        getGate: () => provisionalGate,
        isPaused: () => abort.signal.aborted,
        onLevel: (next) => {
          setLevel(next);
          if (!listening) noiseLevels.push(next);
        },
        onError: (message) => {
          stopRun();
          setPhase({ kind: "failed", message });
        },
        onUtterance: ({ pcm, peakLevel }) => {
          if (heard.length + pending >= SAMPLE_TARGET) return;
          pending += 1;
          void transcribeUtterance({ prepared, pcm, options, signal: abort.signal })
            .then((text) => {
              if (text === null || !text.trim() || abort.signal.aborted) return;
              heard.push(text.trim());
              speechPeaks.push(peakLevel);
              setPhase({ kind: "samples", heard: [...heard] });
            })
            .catch(() => undefined)
            .finally(() => {
              pending -= 1;
              if (heard.length >= SAMPLE_TARGET) finish();
            });
        },
      });
    } catch (error) {
      stopRun();
      setPhase({ kind: "failed", message: error instanceof Error ? error.message : String(error) });
      return;
    }

    window.setTimeout(() => {
      if (runRef.current !== run) return;
      listening = true;
      // Open the gate a little above the room so every "Tess" gets segmented and measured.
      provisionalGate = Math.max(0.012, computeSpeechGate({ noiseLevels, speechPeaks: [] }) * 0.8);
      setPhase({ kind: "samples", heard: [] });
      window.setTimeout(finish, SAMPLE_TIMEOUT_MS);
    }, NOISE_MS);
  });

  const save = (result: Result) => {
    void updateTessSettings({
      tessVoiceProfile: {
        speechGate: result.gate,
        wakeAliases: acceptSpellings ? [...result.aliases] : [],
        calibratedAt: new Date().toISOString(),
      },
    });
    setPhase({ kind: "idle" });
  };

  const profile = settings.tessVoiceProfile;
  const description = profile
    ? gt`{count, plural, one {Tuned to your voice. Mic gate ${{ gate: tessSpeechGate(settings).toFixed(3) }}, ${{ count: profile.wakeAliases.length }} accepted spelling.} other {Tuned to your voice. Mic gate ${{ gate: tessSpeechGate(settings).toFixed(3) }}, ${{ count: profile.wakeAliases.length }} accepted spellings.}}`
    : gt`Measure your room and your voice so Tess wakes for you and ignores background noise.`;

  return (
    <SettingsRow
      title={gt`Train on my voice`}
      description={description}
      control={
        phase.kind === "quiet" || phase.kind === "samples" ? (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={() => {
              stopRun();
              setPhase({ kind: "idle" });
            }}
          >
            <XIcon />
            <T>Cancel</T>
          </Button>
        ) : (
          <div className="flex items-center gap-1.5">
            {profile ? (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => void updateTessSettings({ tessVoiceProfile: null })}
              >
                <T>Reset</T>
              </Button>
            ) : null}
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={!prepared}
              onClick={() => void start()}
            >
              <MicIcon />
              {profile ? <T>Recalibrate</T> : <T>Start</T>}
            </Button>
          </div>
        )
      }
    >
      {phase.kind === "quiet" ? (
        <div className="mt-2 flex items-center gap-2 text-xs text-muted-foreground">
          <VoiceWaveform level={level} />
          <T>Stay quiet for a few seconds…</T>
        </div>
      ) : null}
      {phase.kind === "samples" ? (
        <div className="mt-2 flex flex-col gap-1.5 text-xs">
          <div className="flex items-center gap-2 text-muted-foreground">
            <VoiceWaveform level={level} />
            <T>
              Say “Tess” with a short pause after each one (<Var>{phase.heard.length}</Var> of{" "}
              <Var>{SAMPLE_TARGET}</Var>)
            </T>
          </div>
          {phase.heard.length > 0 ? (
            <p className="text-muted-foreground">
              <T>
                Heard: <Var>{phase.heard.join(" · ")}</Var>
              </T>
            </p>
          ) : null}
        </div>
      ) : null}
      {phase.kind === "failed" ? (
        <p className="mt-2 text-xs text-destructive">{phase.message}</p>
      ) : null}
      {phase.kind === "done" ? (
        <CalibrationResult
          result={phase.result}
          sensitivity={settings.tessWakeWordSensitivity}
          acceptSpellings={acceptSpellings}
          onAcceptSpellingsChange={setAcceptSpellings}
          onSave={() => save(phase.result)}
          onDiscard={() => setPhase({ kind: "idle" })}
        />
      ) : null}
    </SettingsRow>
  );
}

function CalibrationResult(props: {
  readonly result: Result;
  readonly sensitivity: Parameters<typeof scoreWakeSamples>[1]["sensitivity"];
  readonly acceptSpellings: boolean;
  readonly onAcceptSpellingsChange: (next: boolean) => void;
  readonly onSave: () => void;
  readonly onDiscard: () => void;
}) {
  const { result } = props;
  const score = scoreWakeSamples(result.heard, {
    sensitivity: props.sensitivity,
    aliases: result.aliases,
  });
  return (
    <div className="mt-2 flex flex-col gap-2 rounded-lg border border-border/60 bg-muted/30 p-2.5 text-xs">
      <p>
        <T>
          Heard: <Var>{result.heard.join(" · ")}</Var>
        </T>
      </p>
      <p className="text-muted-foreground">
        <T>
          Woke on <Var>{score.before}</Var> of <Var>{score.total}</Var> tries. New mic gate:{" "}
          <Var>{result.gate.toFixed(3)}</Var>.
        </T>
      </p>
      {result.aliases.length > 0 ? (
        <label className="flex items-start gap-2">
          <Checkbox
            checked={props.acceptSpellings}
            onCheckedChange={(checked) => props.onAcceptSpellingsChange(checked === true)}
          />
          <span>
            <T>
              Also wake on <Var>{result.aliases.join(", ")}</Var> (<Var>{score.after}</Var> of{" "}
              <Var>{score.total}</Var>). Saying these words on their own will wake Tess too.
            </T>
          </span>
        </label>
      ) : null}
      <div className="flex items-center gap-1.5">
        <Button type="button" size="xs" onClick={props.onSave}>
          <T>Save</T>
        </Button>
        <Button type="button" size="xs" variant="ghost" onClick={props.onDiscard}>
          <T>Discard</T>
        </Button>
      </div>
    </div>
  );
}
