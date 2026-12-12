// oxlint-disable effecttsgo/effect-fn-opportunity, effecttsgo/global-timers, effecttsgo/node-builtin-import -- The line-oriented Node child needs per-request timers outside an Effect scope.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { BackgroundWorkspaceError } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";

export interface NativeStartResult {
  readonly permissions: {
    readonly screenRecording: string;
    readonly accessibility: string;
  };
  readonly display: unknown;
  readonly ownedPids: ReadonlyArray<number>;
  readonly windows?: ReadonlyArray<Record<string, unknown>>;
}

export interface NativeCaptureResult {
  readonly image: {
    readonly mimeType: "image/png";
    readonly data: string;
    readonly width: number;
    readonly height: number;
  };
}

export interface NativeLaunchResult {
  readonly pid: number;
  readonly windows: ReadonlyArray<Record<string, unknown>>;
}

export interface TessWorkspaceNativeSession {
  readonly status: () => Effect.Effect<NativeStartResult, BackgroundWorkspaceError>;
  readonly capture: (input: {
    readonly windowId?: number;
  }) => Effect.Effect<NativeCaptureResult, BackgroundWorkspaceError>;
  readonly axTree: (input: {
    readonly pid: number;
  }) => Effect.Effect<unknown, BackgroundWorkspaceError>;
  readonly act: (
    action: Record<string, unknown>,
  ) => Effect.Effect<unknown, BackgroundWorkspaceError>;
  readonly stop: () => Effect.Effect<void>;
}

export class TessWorkspaceNative extends Context.Service<
  TessWorkspaceNative,
  {
    readonly available: boolean;
    readonly start: (input: {
      readonly sessionId: string;
      readonly width: number;
      readonly height: number;
    }) => Effect.Effect<TessWorkspaceNativeSession, BackgroundWorkspaceError>;
    readonly startRealScreen: (input: {
      readonly sessionId: string;
    }) => Effect.Effect<TessWorkspaceNativeSession, BackgroundWorkspaceError>;
  }
>()("t3/workspace/background/TessWorkspaceNative") {}

const workspaceError = (operation: string, cause: unknown, sessionId?: string) =>
  new BackgroundWorkspaceError({
    operation,
    ...(sessionId === undefined ? {} : { sessionId }),
    reason: cause instanceof Error ? cause.message : String(cause),
  });

const defaultHelperPath = (architecture: NodeJS.Architecture) => {
  const envPath = process.env.TESS_WORKSPACE_HELPER_PATH;
  if (envPath !== undefined && envPath.length > 0) return envPath;
  const repoRoot = NodeURL.fileURLToPath(new URL("../../../../../", import.meta.url));
  const arch = architecture === "x64" ? "x64" : architecture;
  const packagedDevBuild = NodePath.join(
    repoRoot,
    "native/tess-workspace/build",
    arch,
    "tess-workspace",
  );
  if (NodeFS.existsSync(packagedDevBuild)) return packagedDevBuild;
  return NodePath.join(repoRoot, "native/tess-workspace/.build/debug/tess-workspace");
};

class JsonLineHelper implements TessWorkspaceNativeSession {
  readonly #child: NodeChildProcess.ChildProcess;
  readonly #pending = new Map<
    string,
    { resolve: (value: unknown) => void; reject: (cause: Error) => void }
  >();
  #buffer = "";
  #nextId = 0;
  #stopped = false;

  readonly sessionId: string;

  constructor(child: NodeChildProcess.ChildProcess, sessionId: string) {
    this.#child = child;
    this.sessionId = sessionId;
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => this.#read(chunk));
    child.stderr?.setEncoding("utf8");
    child.on("exit", (code, signal) => {
      const error = new Error(
        `tess-workspace exited before the session stopped (code ${code ?? "null"}, signal ${signal ?? "null"}).`,
      );
      for (const pending of this.#pending.values()) pending.reject(error);
      this.#pending.clear();
    });
  }

  #read(chunk: string) {
    this.#buffer += chunk;
    for (;;) {
      const newline = this.#buffer.indexOf("\n");
      if (newline < 0) return;
      const line = this.#buffer.slice(0, newline);
      this.#buffer = this.#buffer.slice(newline + 1);
      if (line.length === 0) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (typeof parsed !== "object" || parsed === null) continue;
      const record = parsed as {
        readonly type?: unknown;
        readonly id?: unknown;
        readonly ok?: unknown;
        readonly result?: unknown;
        readonly error?: unknown;
      };
      if (record.type === "ready") continue;
      const id = typeof record.id === "string" ? record.id : undefined;
      if (id === undefined) continue;
      const pending = this.#pending.get(id);
      if (pending === undefined) continue;
      this.#pending.delete(id);
      if (record.ok === true) {
        pending.resolve(record.result ?? {});
        continue;
      }
      const errorObject =
        typeof record.error === "object" && record.error !== null
          ? (record.error as { readonly message?: unknown })
          : undefined;
      pending.reject(
        new Error(
          typeof errorObject?.message === "string"
            ? errorObject.message
            : "tess-workspace request failed.",
        ),
      );
    }
  }

  #request<T>(type: string, payload: Record<string, unknown>, timeoutMs = 10_000): Promise<T> {
    if (this.#stopped && type !== "stop")
      return Promise.reject(new Error("The workspace helper is stopped."));
    const id = `r${++this.#nextId}`;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`tess-workspace ${type} timed out.`));
      }, timeoutMs);
      this.#pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value as T);
        },
        reject: (cause) => {
          clearTimeout(timer);
          reject(cause);
        },
      });
      this.#child.stdin?.write(`${JSON.stringify({ id, type, ...payload })}\n`, (error) => {
        if (error) {
          clearTimeout(timer);
          this.#pending.delete(id);
          reject(error);
        }
      });
    });
  }

  startRealScreen = () => this.#request<NativeStartResult>("start_real", {}, 10_000);

  startDisplay = (width: number, height: number) => {
    let displaySerial = 0x5453;
    for (const character of this.sessionId)
      displaySerial = (displaySerial * 31 + character.charCodeAt(0)) >>> 0;
    return this.#request<NativeStartResult>(
      "start",
      { width, height, serial: displaySerial },
      15_000,
    );
  };

  status = () =>
    Effect.promise(() => this.#request<NativeStartResult>("status", {})).pipe(
      Effect.mapError((cause) => workspaceError("status", cause, this.sessionId)),
    );

  capture = (input: { readonly windowId?: number }) =>
    Effect.promise(() => this.#request<NativeCaptureResult>("capture", { ...input }, 15_000)).pipe(
      Effect.mapError((cause) => workspaceError("capture", cause, this.sessionId)),
    );

  axTree = (input: { readonly pid: number }) =>
    Effect.promise(() => this.#request<unknown>("ax_tree", input)).pipe(
      Effect.mapError((cause) => workspaceError("axTree", cause, this.sessionId)),
    );

  act = (action: Record<string, unknown>) =>
    Effect.promise(() => this.#request<unknown>("act", { action }, 20_000)).pipe(
      Effect.mapError((cause) => workspaceError("act", cause, this.sessionId)),
    );

  stop = () =>
    Effect.promise(async () => {
      if (this.#stopped) return;
      this.#stopped = true;
      try {
        await this.#request("stop", {}, 3_000);
      } catch {}
      this.#child.stdin?.end();
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          try {
            this.#child.kill("SIGKILL");
          } catch {}
          resolve();
        }, 1_000);
        this.#child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }).pipe(Effect.orDie);
}

const spawnHelperSession = (
  executablePath: string,
  sessionId: string,
  start: (helper: JsonLineHelper) => Promise<unknown>,
) =>
  new Promise<TessWorkspaceNativeSession>((resolve, reject) => {
    const child = NodeChildProcess.spawn(executablePath, [], {
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });
    const helper = new JsonLineHelper(child, sessionId);
    child.once("error", reject);
    child.once("spawn", () => {
      start(helper).then(
        () => resolve(helper),
        (cause) => {
          try {
            child.kill("SIGKILL");
          } catch {}
          reject(cause);
        },
      );
    });
  });

const unavailable = (sessionId: string, reason: string) =>
  Effect.fail(
    new BackgroundWorkspaceError({
      operation: "start",
      sessionId,
      reason,
    }),
  );

export const layer = Layer.effect(
  TessWorkspaceNative,
  Effect.gen(function* () {
    const platform = yield* HostProcess.Platform;
    if (platform !== "darwin") {
      return {
        available: false,
        start: ({ sessionId }: { sessionId: string }) =>
          unavailable(sessionId, "The macOS workspace helper is only available on macOS."),
        startRealScreen: ({ sessionId }: { sessionId: string }) =>
          unavailable(sessionId, "The macOS screen helper is only available on macOS."),
      };
    }
    const architecture = yield* HostProcess.Architecture;
    const executablePath = defaultHelperPath(architecture);
    if (!NodeFS.existsSync(executablePath)) {
      return {
        available: false,
        start: ({ sessionId }: { sessionId: string }) =>
          unavailable(
            sessionId,
            `tess-workspace is not built at ${executablePath}. Run swift build in native/tess-workspace.`,
          ),
        startRealScreen: ({ sessionId }: { sessionId: string }) =>
          unavailable(
            sessionId,
            `tess-workspace is not built at ${executablePath}. Run swift build in native/tess-workspace.`,
          ),
      };
    }
    return {
      available: true,
      start: ({ sessionId, width, height }) =>
        Effect.promise(() =>
          spawnHelperSession(executablePath, sessionId, (helper) =>
            helper.startDisplay(width, height),
          ),
        ).pipe(Effect.mapError((cause) => workspaceError("start", cause, sessionId))),
      startRealScreen: ({ sessionId }) =>
        Effect.promise(() =>
          spawnHelperSession(executablePath, sessionId, (helper) => helper.startRealScreen()),
        ).pipe(Effect.mapError((cause) => workspaceError("startRealScreen", cause, sessionId))),
    };
  }),
);
