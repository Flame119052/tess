// @effect-diagnostics nodeBuiltinImport:off -- This platform boundary talks to macOS capture and OCR helpers through Node.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import type { TessActivityCaptureSource, TessActivityPermissionState } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";

export class TessActivityCaptureError extends Schema.TaggedError<TessActivityCaptureError>()(
  "TessActivityCaptureError",
  {
    code: Schema.Literals([
      "permission_missing",
      "unsupported",
      "capture_failed",
      "ocr_failed",
      "secure_input",
    ]),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export interface TessActivitySample {
  readonly appName: string;
  readonly bundleId: string | null;
  readonly windowTitle: string | null;
  readonly url: string | null;
  readonly secureInput: boolean;
  readonly permission: TessActivityPermissionState;
  readonly source: TessActivityCaptureSource;
}

export interface TessActivityDeepCapture {
  readonly appName: string | null;
  readonly bundleId: string | null;
  readonly windowTitle: string | null;
  readonly url: string | null;
  readonly source: "accessibility" | "screenshot_ocr" | "unavailable";
  readonly accessibilityText: string | null;
  readonly ocrText: string | null;
  readonly screenshotUsed: boolean;
  readonly secureInputSkipped: boolean;
  readonly permission: TessActivityPermissionState;
  readonly truncated: boolean;
}

export class TessActivityCapture extends Context.Service<
  TessActivityCapture,
  {
    /** A low-frequency foreground sampler; the timeline writes only changes plus dwell heartbeats. */
    readonly changes: Stream.Stream<void>;
    readonly sample: Effect.Effect<TessActivitySample, TessActivityCaptureError>;
    readonly deepLook: (
      maxChars: number,
    ) => Effect.Effect<TessActivityDeepCapture, TessActivityCaptureError>;
  }
>()("t3/tess/TessActivityCapture") {}

const execFile = (file: string, args: ReadonlyArray<string>, timeout = 5_000) =>
  new Promise<string>((resolve, reject) => {
    NodeChildProcess.execFile(
      file,
      [...args],
      { timeout, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
  });

const MAC_FRONTMOST_SCRIPT = `
ObjC.import("AppKit");
function run() {
  const app = $.NSWorkspace.sharedWorkspace.frontmostApplication;
  if (app.isNil()) return "";
  return JSON.stringify({
    name: String(app.localizedName.js || ""),
    bundleId: String(app.bundleIdentifier.js || ""),
  });
}`;

const MAC_BUNDLE_ID_SCRIPT = `
ObjC.import("AppKit");
function run(argv) {
  const pid = Number(argv[0]);
  const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(pid);
  if (app.isNil()) return "";
  return String(app.bundleIdentifier.js || "");
}`;

const MacFrontmostResult = Schema.Struct({
  name: Schema.optionalKey(Schema.String),
  bundleId: Schema.optionalKey(Schema.String),
});
const decodeMacFrontmostResult = Schema.decodeUnknownEffect(
  Schema.fromJsonString(MacFrontmostResult),
);

const macAppOnlySample = Effect.gen(function* () {
  const output = yield* Effect.tryPromise({
    try: async () =>
      (
        await execFile("/usr/bin/osascript", ["-l", "JavaScript", "-e", MAC_FRONTMOST_SCRIPT])
      ).trim(),
    catch: () =>
      new TessActivityCaptureError({
        code: "permission_missing",
        detail:
          "Accessibility permission is missing, and the app-only foreground fallback could not read the frontmost application.",
      }),
  });
  if (!output) {
    return yield* new TessActivityCaptureError({
      code: "permission_missing",
      detail: "macOS did not report a foreground application.",
    });
  }
  const decoded = yield* decodeMacFrontmostResult(output).pipe(
    Effect.mapError(
      () =>
        new TessActivityCaptureError({
          code: "capture_failed",
          detail: "macOS returned an unreadable foreground application response.",
        }),
    ),
  );
  return {
    appName: decoded.name || "Unknown app",
    bundleId: decoded.bundleId || null,
    windowTitle: null,
    url: null,
    secureInput: false,
    permission: "missing" as const,
    source: "app_only" as const,
  } satisfies TessActivitySample;
});

const isSecureElement = (element: {
  readonly role: string;
  readonly focused: boolean;
  readonly raw: Record<string, unknown>;
}) => {
  const role = element.role.toLowerCase();
  const rawText = Object.entries(element.raw)
    .map(([key, value]) => `${key}:${String(value)}`)
    .join(" ")
    .toLowerCase();
  return (
    role.includes("secure") ||
    (element.focused && (rawText.includes("securetextfield") || rawText.includes("secure_text")))
  );
};

const parseHttpUrl = (value: unknown) => {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value.trim());
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
};

interface Xa11yElementLike {
  readonly role: string;
  readonly name: string | null;
  readonly value: string | null;
  readonly description: string | null;
  readonly focused: boolean;
  readonly active: boolean;
  readonly raw: Record<string, unknown>;
  children(): Promise<ReadonlyArray<Xa11yElementLike>>;
}

async function inspectWindow(window: Xa11yElementLike, collectText: boolean, maxChars: number) {
  const stack: Array<{ readonly element: Xa11yElementLike; readonly depth: number }> = [
    { element: window, depth: 0 },
  ];
  const seenText = new Set<string>();
  let text = "";
  let nodes = 0;
  let url: string | null = null;
  let secureInput = false;
  let truncated = false;
  while (stack.length > 0 && nodes < 400) {
    const current = stack.pop()!;
    nodes += 1;
    const element = current.element;
    if (isSecureElement(element)) {
      secureInput = true;
      continue;
    }
    for (const [key, value] of Object.entries(element.raw)) {
      if (!key.toLowerCase().includes("url")) continue;
      url ??= parseHttpUrl(value);
    }
    const label = `${element.name ?? ""} ${element.description ?? ""}`.toLowerCase();
    if (
      url === null &&
      element.role.toLowerCase().includes("text") &&
      /address|location|url/.test(label)
    ) {
      url = parseHttpUrl(element.value);
    }
    if (collectText) {
      for (const candidate of [element.name, element.value]) {
        const value = candidate?.replaceAll("\0", "").trim();
        if (!value || seenText.has(value)) continue;
        seenText.add(value);
        const separator = text ? "\n" : "";
        if (text.length + separator.length + value.length > maxChars) {
          truncated = true;
          continue;
        }
        text += separator + value;
      }
    }
    if (current.depth < 7) {
      try {
        const children = await element.children();
        for (const child of [...children].reverse()) {
          stack.push({ element: child, depth: current.depth + 1 });
        }
      } catch {
        // A single stale AX node must not discard the rest of the window.
      }
    }
  }
  if (stack.length > 0) truncated = true;
  return { text, url, secureInput, truncated };
}

const permissionError = (cause: unknown, detail: string) => {
  const text = cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause);
  const missing = text.includes("PermissionDenied") || text.includes("AccessibilityNotEnabled");
  const unsupported = /ActionNotSupported|unsupported|not supported/i.test(text);
  return new TessActivityCaptureError({
    code: missing ? "permission_missing" : unsupported ? "unsupported" : "capture_failed",
    detail: missing
      ? "Accessibility permission is missing. Enable it for the T3 server host in System Settings → Privacy & Security → Accessibility."
      : `${detail} ${text}`,
  });
};

const isTessActivityCaptureError = Schema.is(TessActivityCaptureError);
const timelineWakeupEvents = new Set([
  "nameChanged",
  "windowOpened",
  "windowClosed",
  "windowActivated",
  "windowDeactivated",
]);

let captureCounter = 0;

const VISION_OCR_SWIFT = `
import AppKit
import Vision
import Foundation

let imagePath = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : ""
guard let image = NSImage(contentsOfFile: imagePath) else {
  FileHandle.standardError.write("could not load image\\n".data(using: .utf8)!)
  exit(2)
}
var rect = CGRect(origin: .zero, size: image.size)
guard let cgImage = image.cgImage(forProposedRect: &rect, context: nil, hints: nil) else {
  FileHandle.standardError.write("could not decode image\\n".data(using: .utf8)!)
  exit(2)
}
let request = VNRecognizeTextRequest()
request.recognitionLevel = .accurate
request.usesLanguageCorrection = true
let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
try handler.perform([request])
let lines = (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }
print(lines.joined(separator: "\\n"))
`;

const writeOcrHelper = async (directory: string) => {
  const script = NodePath.join(directory, "TessVisionOCR.swift");
  await NodeFSP.mkdir(directory, { recursive: true });
  const existing = await NodeFSP.readFile(script, "utf8").catch(() => null);
  if (existing !== VISION_OCR_SWIFT) await NodeFSP.writeFile(script, VISION_OCR_SWIFT);
  return script;
};

const makeCapture = (stateDirectory: string, platform: NodeJS.Platform) => {
  const loadXa11y = () => import("@crowecawcaw/xa11y");
  const bundleIds = new Map<string, string | null>();
  const bundleIdFor = async (app: { readonly name: string; readonly pid: number | null }) => {
    if (platform !== "darwin" || app.pid === null) return null;
    const key = `${app.pid}:${app.name}`;
    const cached = bundleIds.get(key);
    if (cached !== undefined) return cached;
    try {
      const output = await execFile("/usr/bin/osascript", [
        "-l",
        "JavaScript",
        "-e",
        MAC_BUNDLE_ID_SCRIPT,
        String(app.pid),
      ]);
      const bundleId = output.trim() || null;
      bundleIds.set(key, bundleId);
      return bundleId;
    } catch {
      bundleIds.set(key, null);
      return null;
    }
  };

  const foregroundWindow = Effect.tryPromise({
    try: async () => {
      const xa11y = await loadXa11y();
      const app = await xa11y.App.foreground({ timeout: 0 });
      const windows = await app.windows();
      const window = windows.find((candidate) => candidate.active) ?? windows[0];
      if (!window) throw new Error("The foreground application did not expose a window.");
      const bundleId = await bundleIdFor(app);
      return { app, window, bundleId };
    },
    catch: (cause) => permissionError(cause, "Could not inspect the foreground window."),
  });

  const sample = foregroundWindow.pipe(
    Effect.flatMap(({ app, window, bundleId }) =>
      Effect.tryPromise({
        try: async () => {
          const inspected = await inspectWindow(window, false, 0);
          return {
            appName: app.name,
            bundleId,
            windowTitle: window.name?.trim() || null,
            url: inspected.url,
            secureInput: inspected.secureInput,
            permission: "granted" as const,
            source: "accessibility" as const,
          } satisfies TessActivitySample;
        },
        catch: (cause) => permissionError(cause, "Could not read the foreground window title."),
      }),
    ),
    Effect.catchIf(
      (error) => error.code === "permission_missing" && platform === "darwin",
      () => macAppOnlySample,
    ),
  );

  const deepLook = (maxChars: number) =>
    foregroundWindow.pipe(
      Effect.flatMap(({ app, window, bundleId }) =>
        Effect.tryPromise({
          try: async (): Promise<TessActivityDeepCapture> => {
            const inspected = await inspectWindow(window, true, maxChars);
            if (inspected.secureInput) {
              throw new TessActivityCaptureError({
                code: "secure_input",
                detail:
                  "The focused window contains secure input, so Tess did not read or photograph it.",
              });
            }
            const base = {
              appName: app.name,
              bundleId,
              windowTitle: window.name?.trim() || null,
              url: inspected.url,
              permission: "granted" as const,
            };
            if (inspected.text.trim().length >= 20) {
              return {
                ...base,
                source: "accessibility",
                accessibilityText: inspected.text,
                ocrText: null,
                screenshotUsed: false,
                secureInputSkipped: false,
                truncated: inspected.truncated,
              };
            }
            if (platform !== "darwin") {
              return {
                ...base,
                source: "unavailable",
                accessibilityText: inspected.text || null,
                ocrText: null,
                screenshotUsed: false,
                secureInputSkipped: false,
                truncated: inspected.truncated,
              };
            }
            const xa11y = await loadXa11y();
            const shot = await xa11y.screenshot({ element: window });
            const temporaryDirectory = NodePath.join(stateDirectory, "tess", "awareness-tmp");
            const script = await writeOcrHelper(temporaryDirectory);
            captureCounter += 1;
            const image = NodePath.join(
              temporaryDirectory,
              `capture-${process.pid}-${captureCounter}.png`,
            );
            try {
              await NodeFSP.writeFile(image, shot.toPng());
              const ocr = (await execFile("/usr/bin/swift", [script, image], 20_000)).trim();
              return {
                ...base,
                source: "screenshot_ocr",
                accessibilityText: inspected.text || null,
                ocrText: ocr || null,
                screenshotUsed: true,
                secureInputSkipped: false,
                truncated: inspected.truncated,
              };
            } finally {
              await NodeFSP.rm(image, { force: true }).catch(() => undefined);
            }
          },
          catch: (cause) =>
            isTessActivityCaptureError(cause)
              ? cause
              : permissionError(cause, "Could not capture the focused window."),
        }),
      ),
    );

  // xa11y subscriptions wake Tess for foreground-window and title changes. The one-minute
  // heartbeat is only a dwell/resubscription backstop; it does not walk the tree continuously.
  const eventDrivenChanges = Stream.callback<void>((queue) =>
    Effect.gen(function* () {
      const scope = yield* Scope.Scope;
      const runFork = Effect.runForkWith(yield* Effect.context<never>());
      let closed = false;
      let generation = 0;
      let subscription: { readonly close: () => void } | null = null;
      let retryPending = false;

      const scheduleRefresh = (delayMs: number) => {
        if (closed || retryPending) return;
        retryPending = true;
        runFork(
          Effect.forkIn(
            Effect.sleep(delayMs).pipe(
              Effect.andThen(
                Effect.suspend(() => {
                  retryPending = false;
                  return refreshEffect();
                }),
              ),
              Effect.ignore,
            ),
            scope,
          ),
        );
      };

      const refreshEffect = Effect.fn("TessActivityCapture.refreshSubscription")(function* () {
        if (closed) return;
        const current = ++generation;
        const acquired = yield* Effect.tryPromise({
          try: async () => {
            const xa11y = await loadXa11y();
            const app = await xa11y.App.foreground({ timeout: 0 });
            const next = await app.subscribe();
            return { next };
          },
          catch: () => null,
        }).pipe(Effect.orElseSucceed(() => null));
        if (acquired === null) {
          scheduleRefresh(60_000);
          return;
        }
        if (closed || current !== generation) {
          acquired.next.close();
          return;
        }
        subscription?.close();
        subscription = acquired.next;
        // If a deactivated-window notification is dropped, this slow resubscription still moves
        // the observer to the next foreground app instead of leaving it on the previous one.
        scheduleRefresh(60_000);
        acquired.next.on("event", (event) => {
          if (!timelineWakeupEvents.has(event.type)) return;
          if (event.type === "nameChanged") {
            const role = event.target?.role.toLowerCase() ?? "";
            if (role && !role.includes("window")) return;
          }
          Queue.offerUnsafe(queue, undefined);
          if (event.type === "windowDeactivated" || event.type === "windowClosed") {
            scheduleRefresh(50);
          }
        });
      });

      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          closed = true;
          subscription?.close();
        }),
      );
      yield* Effect.forkIn(refreshEffect(), scope);
    }),
  );

  return TessActivityCapture.of({
    changes: Stream.merge(eventDrivenChanges, Stream.tick("60 seconds")),
    sample,
    deepLook,
  });
};

export const layer = Layer.effect(
  TessActivityCapture,
  Effect.gen(function* () {
    const platform = yield* HostProcess.Platform;
    const config = yield* ServerConfig.ServerConfig;
    return makeCapture(config.stateDir, platform);
  }),
);
