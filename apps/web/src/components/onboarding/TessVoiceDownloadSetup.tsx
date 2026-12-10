import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import {
  createTessModelDownloadController,
  type TessModelDownloadController,
} from "@t3tools/client-runtime/tess-runtime";
import { AuthOrchestrationOperateScope, type TessModelDownloadPreflight } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { T, useGT } from "gt-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";
import { getFormattingLocale } from "../../i18n/runtime";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { useEnvironmentScope, usePreparedConnection } from "../../state/session";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";

const VOICE_DOWNLOAD_MODEL_ID = "phonon-31m-ptts";

const decimalFormats = new Map<string, Intl.NumberFormat>();

function formatDownloadSize(bytes: number): string {
  const units = ["KB", "MB", "GB", "TB"] as const;
  let scaled = Math.max(0, bytes) / 1_000;
  let unitIndex = 0;
  while (scaled >= 1_000 && unitIndex < units.length - 1) {
    scaled /= 1_000;
    unitIndex += 1;
  }
  const digits = scaled >= 100 ? 0 : scaled >= 10 ? 1 : 2;
  const locale = getFormattingLocale();
  const key = `${locale ?? "default"}:${digits}`;
  let format = decimalFormats.get(key);
  if (!format) {
    format = new Intl.NumberFormat(locale, {
      minimumFractionDigits: 0,
      maximumFractionDigits: digits,
      useGrouping: false,
    });
    decimalFormats.set(key, format);
  }
  return `${format.format(scaled)} ${units[unitIndex]}`;
}

type PreflightState =
  | {
      readonly controller: TessModelDownloadController;
      readonly state: "checking" | "failed";
    }
  | {
      readonly controller: TessModelDownloadController;
      readonly state: "ready";
      readonly preflight: TessModelDownloadPreflight;
    };

const controllers = new Map<
  PreparedConnection["environmentId"],
  { prepared: PreparedConnection; controller: TessModelDownloadController }
>();

function voiceDownloadController(prepared: PreparedConnection): TessModelDownloadController {
  const cached = controllers.get(prepared.environmentId);
  if (cached?.prepared === prepared) return cached.controller;
  const controller = createTessModelDownloadController({
    prepared,
    modelId: VOICE_DOWNLOAD_MODEL_ID,
  });
  controllers.set(prepared.environmentId, { prepared, controller });
  return controller;
}

function VoiceDownloadCard({
  prepared,
  canOperate,
}: {
  readonly prepared: PreparedConnection;
  readonly canOperate: boolean;
}) {
  const gt = useGT();
  const controller = voiceDownloadController(prepared);
  const [preflightState, setPreflightState] = useState<PreflightState | null>(null);
  const preflightGeneration = useRef(0);
  const [busyAction, setBusyAction] = useState<"start" | "retry" | "cancel" | null>(null);
  const [actionFailed, setActionFailed] = useState(false);

  const status = useSyncExternalStore(controller.subscribe, controller.getStatus);

  const loadPreflight = useStableCallback(
    (nextController: TessModelDownloadController, markChecking: boolean) => {
      const generation = ++preflightGeneration.current;
      if (markChecking) setPreflightState({ controller: nextController, state: "checking" });
      void nextController.preflight().then(
        (preflight) => {
          if (preflightGeneration.current === generation) {
            setPreflightState({ controller: nextController, state: "ready", preflight });
          }
        },
        () => {
          if (preflightGeneration.current === generation) {
            setPreflightState({ controller: nextController, state: "failed" });
          }
        },
      );
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- checks free disk space before the download can start
  useEffect(() => {
    loadPreflight(controller, false);
    return () => {
      preflightGeneration.current += 1;
    };
  }, [controller, loadPreflight]);

  const currentPreflightState =
    preflightState?.controller === controller ? preflightState : null;
  const preflight =
    currentPreflightState && currentPreflightState.state === "ready"
      ? currentPreflightState.preflight
      : undefined;
  const preflightChecking =
    currentPreflightState?.state !== "ready" && currentPreflightState?.state !== "failed";
  const preflightFailed = currentPreflightState?.state === "failed";

  const state = status?.state ?? "not_started";
  const active = state === "downloading" || state === "verifying";
  const interrupted = state === "failed" || state === "cancelled";
  const completed = state === "completed";
  const bytesTotal = status?.bytesTotal ?? preflight?.bytesTotal ?? 0;
  const bytesDone = Math.min(
    status?.bytesDone ?? (preflight ? preflight.bytesTotal - preflight.bytesRemaining : 0),
    bytesTotal,
  );
  const percent = bytesTotal > 0 ? Math.min(100, Math.floor((bytesDone / bytesTotal) * 100)) : 0;
  const canStart =
    canOperate && preflight?.fits === true && !active && !completed && busyAction === null;
  const primaryAction = interrupted ? "retry" : "start";

  const runAction = async (action: "start" | "retry" | "cancel") => {
    if (busyAction !== null) return;
    setBusyAction(action);
    setActionFailed(false);
    const failure = await controller[action]().then(
      () => false,
      () => true,
    );
    if (failure) setActionFailed(true);
    setBusyAction(null);
  };

  const recheckDisk = () => {
    if (busyAction !== null) return;
    setActionFailed(false);
    loadPreflight(controller, true);
  };

  const statusText =
    status === null
      ? gt`Checking saved progress…`
      : state === "downloading"
        ? gt`Downloading`
        : state === "verifying"
          ? gt`Verifying the voice files`
          : completed
            ? gt`Voice files are ready`
            : interrupted
              ? gt`Progress is saved`
              : gt`Ready to download`;
  const primaryLabel =
    busyAction === "start"
      ? gt`Starting…`
      : busyAction === "retry"
        ? gt`Resuming…`
        : interrupted
          ? gt`Resume download`
          : gt`Download voice`;

  return (
    <div className="flex flex-col gap-5 text-white/82">
      <p className="leading-6 text-white/68">
        <T>
          Delia is Tess’s voice. Save her voice files on this computer so she does not need to
          download them later.
        </T>
      </p>
      <section
        aria-label={gt`Tess’s voice download`}
        className="rounded-3xl border border-white/10 bg-white/[0.035] p-5"
      >
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <div className="flex items-center gap-2">
              <h2 className="font-tess-display text-2xl text-white"><T>Delia</T></h2>
              {completed ? (
                <span className="rounded-full border border-tess-lake/35 px-2 py-0.5 text-xs text-tess-lake">
                  <T>Ready</T>
                </span>
              ) : null}
            </div>
            <p className="mt-1 text-sm text-white/58">
              <T>Tess’s voice</T>
            </p>
            <p className="mt-1 text-xs text-white/40">
              {bytesTotal > 0
                ? gt`About ${{ size: formatDownloadSize(bytesTotal) }} · ${{ model: "Phonon 31M" }}`
                : gt`Checking size…`}
            </p>
          </div>
          <p role="status" className="text-sm text-white/66">
            {statusText}
          </p>
        </div>

        <div className="mt-4 text-sm text-white/62">
          {preflightChecking ? (
            <T>Checking free space…</T>
          ) : preflightFailed ? (
            <T>Could not check free space yet.</T>
          ) : preflight?.fits ? (
            preflight.bytesRemaining === 0 ? (
              <T>The voice files are already here.</T>
            ) : (
              gt`${{ size: formatDownloadSize(preflight.bytesRemaining) }} left to download · ${{ free: formatDownloadSize(preflight.freeBytes) }} free`
            )
          ) : preflight ? (
            gt`Free up ${{ missing: formatDownloadSize(preflight.missingBytes) }} before downloading.`
          ) : null}
        </div>

        {bytesTotal > 0 && (active || bytesDone > 0 || completed) ? (
          <div className="mt-4">
            <div
              role="progressbar"
              aria-label={gt`Voice download progress`}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={percent}
              className="h-2 overflow-hidden rounded-full bg-white/10"
            >
              <div
                className={cn(
                  "h-full rounded-full transition-[width] duration-500 ease-out",
                  completed ? "bg-tess-lake" : "bg-tess-ember",
                )}
                style={{ width: `${percent}%` }}
              />
            </div>
            <div className="mt-2 flex flex-wrap justify-between gap-2 text-xs text-white/50">
              <span>
                {gt`${{ done: formatDownloadSize(bytesDone) }} of ${{ total: formatDownloadSize(bytesTotal) }}`}
              </span>
              <span>{gt`${{ percent }}%`}</span>
            </div>
          </div>
        ) : null}

        {interrupted ? (
          <p className="mt-4 text-sm text-white/62">
            <T>The connection or download stopped. Resume picks up where it left off.</T>
          </p>
        ) : null}
        {preflight && !preflight.fits ? (
          <p className="mt-4 text-sm text-white/62">
            <T>Tess keeps extra space free so this download does not fill the disk.</T>
          </p>
        ) : null}
        {!canOperate ? (
          <p className="mt-4 text-sm text-white/62">
            <T>
              This connection cannot download Tess’s voice. You can continue and set it up later.
            </T>
          </p>
        ) : null}
        {actionFailed ? (
          <p role="alert" className="mt-4 text-sm text-white/75">
            <T>The download could not continue. Try again.</T>
          </p>
        ) : null}

        <div className="mt-5 flex flex-wrap items-center gap-2">
          {active ? (
            <Button
              type="button"
              variant="outline"
              disabled={busyAction !== null}
              onClick={() => void runAction("cancel")}
            >
              {busyAction === "cancel" ? gt`Pausing…` : gt`Pause download`}
            </Button>
          ) : completed ? null : (
            <Button
              type="button"
              disabled={!canStart}
              onClick={() => void runAction(primaryAction)}
            >
              {primaryLabel}
            </Button>
          )}
          {preflightFailed || (preflight && !preflight.fits) ? (
            <Button type="button" variant="ghost" onClick={recheckDisk}>
              <T>Check space again</T>
            </Button>
          ) : null}
        </div>
      </section>
    </div>
  );
}

export function VoiceDownloadSetup() {
  const environmentId = usePrimaryEnvironmentId();
  const prepared = Option.getOrNull(usePreparedConnection(environmentId));
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);

  if (!prepared) {
    return (
      <p className="leading-6 text-white/65">
        <T>Connect to this computer to save Tess’s voice. You can continue and set it up later.</T>
      </p>
    );
  }
  return (
    <VoiceDownloadCard key={prepared.environmentId} prepared={prepared} canOperate={canOperate} />
  );
}
