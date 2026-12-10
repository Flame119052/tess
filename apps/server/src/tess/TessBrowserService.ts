/** @effect-diagnostics globalDate:skip-file effectFnOpportunity:skip-file nodeBuiltinImport:skip-file -- playwright bridges are promise-based; artifact writes and browser process glue stay in plain async helpers. */
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import {
  type TessBrowserCommandRequest,
  type TessBrowserEvent,
  type TessBrowserState,
  type TessExcalidrawCommandRequest,
  type TessExcalidrawExportPaths,
  type TessExcalidrawState,
} from "@t3tools/contracts";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import { TessBrowserManager, TessBrowserStaleRefError } from "./browser/TessBrowserManager.ts";
import { ExcalidrawSkill } from "./excalidraw/ExcalidrawSkill.ts";
import { renderSvg } from "./excalidraw/renderSvg.ts";

export class TessBrowserError extends Schema.TaggedError<TessBrowserError>()("TessBrowserError", {
  operation: Schema.String,
  detail: Schema.String,
  code: Schema.optional(Schema.Literal("STALE_REF")),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }
}

const errorMessage = (error: unknown) =>
  error instanceof Error && error.message.length > 0 ? error.message : "The browser action failed.";

const isTessBrowserError = Schema.is(TessBrowserError);

const asError = (operation: string, cause: unknown) =>
  isTessBrowserError(cause)
    ? cause
    : new TessBrowserError({
        operation,
        detail: errorMessage(cause),
        cause,
        ...(cause instanceof TessBrowserStaleRefError ? { code: "STALE_REF" as const } : {}),
      });

const now = () => new Date().toISOString();

export class TessBrowserService extends Context.Service<
  TessBrowserService,
  {
    readonly browserState: Effect.Effect<TessBrowserState, TessBrowserError>;
    readonly excalidrawState: Effect.Effect<TessExcalidrawState, TessBrowserError>;
    readonly events: Stream.Stream<TessBrowserEvent>;
    readonly executeBrowser: (
      command: TessBrowserCommandRequest,
    ) => Effect.Effect<unknown, TessBrowserError>;
    readonly executeExcalidraw: (
      command: TessExcalidrawCommandRequest,
    ) => Effect.Effect<unknown, TessBrowserError>;
    readonly closeBrowser: Effect.Effect<{ readonly closed: boolean }, TessBrowserError>;
    readonly closeExcalidraw: Effect.Effect<{ readonly closed: boolean }, TessBrowserError>;
  }
>()("t3/tess/TessBrowserService") {}

const makeWithManager = Effect.fn("TessBrowserService.makeWithManager")(function* (
  browser: TessBrowserManager,
  drawing: ExcalidrawSkill,
  artifactDir: string,
) {
  const events = yield* PubSub.unbounded<TessBrowserEvent>();
  const lock = yield* Semaphore.make(1);
  const lastBrowserAction = yield* Ref.make<{ action: string; at: string } | null>(null);
  const browserError = yield* Ref.make<string | null>(null);
  const excalidrawError = yield* Ref.make<string | null>(null);
  const board = yield* Ref.make<{
    active: boolean;
    revision: number;
    lastExportPaths: TessExcalidrawExportPaths | null;
    updatedAt: string | null;
  }>({ active: false, revision: 0, lastExportPaths: null, updatedAt: null });
  yield* Effect.addFinalizer(() =>
    Effect.promise(() => drawing.close().catch(() => undefined)).pipe(
      Effect.andThen(Effect.promise(() => browser.close().catch(() => undefined))),
      Effect.andThen(PubSub.shutdown(events)),
    ),
  );

  const publish = (event: TessBrowserEvent) => PubSub.publish(events, event).pipe(Effect.asVoid);

  const getBrowserState: Effect.Effect<TessBrowserState, TessBrowserError> = Effect.gen(
    function* () {
      const running = browser.pid !== undefined;
      const tabs = running
        ? yield* Effect.tryPromise({
            try: () => browser.listTabs(),
            catch: (cause) => asError("state", cause),
          })
        : [];
      const lastAction = yield* Ref.get(lastBrowserAction);
      const lastError = yield* Ref.get(browserError);
      return {
        running,
        mode: browser.options.mode,
        pid: browser.pid ?? null,
        activeTabId: browser.activeTab ?? null,
        tabs,
        lastAction: lastAction?.action ?? null,
        lastActionAt: lastAction?.at ?? null,
        lastError,
      } satisfies TessBrowserState;
    },
  );

  const getExcalidrawState: Effect.Effect<TessExcalidrawState, TessBrowserError> = Effect.gen(
    function* () {
      const current = yield* Ref.get(board);
      const scene = current.active ? drawing.scene() : null;
      const appState = scene?.appState;
      const lastError = yield* Ref.get(excalidrawError);
      return {
        active: current.active,
        target: current.active ? drawing.host.target : null,
        localUrl: current.active ? (drawing.host.localUrl ?? null) : null,
        title: typeof appState?.name === "string" ? appState.name : null,
        theme: appState?.theme === "dark" ? "dark" : appState?.theme === "light" ? "light" : null,
        ...(scene ? { svg: renderSvg(scene) } : {}),
        nodeCount: scene?.elements.filter((element) => element.id.startsWith("n:")).length ?? 0,
        linkCount: scene?.elements.filter((element) => element.type === "arrow").length ?? 0,
        revision: current.revision,
        fallbackReason: current.active ? (drawing.host.fallbackReason ?? null) : null,
        lastExportPaths: current.lastExportPaths,
        updatedAt: current.updatedAt,
        lastError,
      } satisfies TessExcalidrawState;
    },
  );

  const publishBrowserState = getBrowserState.pipe(
    Effect.flatMap((state) => publish({ type: "browser_state", state })),
    Effect.ignore,
  );
  const publishExcalidrawState = getExcalidrawState.pipe(
    Effect.flatMap((state) => publish({ type: "excalidraw_state", state })),
    Effect.ignore,
  );

  const markBrowserAction = Effect.fn("TessBrowserService.markBrowserAction")(function* (
    action: string,
    detail?: string,
  ) {
    const at = now();
    yield* Ref.set(lastBrowserAction, { action, at });
    yield* Ref.set(browserError, null);
    yield* publish({ type: "browser_activity", action, at, ...(detail ? { detail } : {}) });
    yield* publishBrowserState;
  });

  const browserFailure = Effect.fn("TessBrowserService.browserFailure")(function* (
    operation: string,
    cause: unknown,
  ) {
    const detail = errorMessage(cause);
    yield* Ref.set(browserError, detail);
    yield* publish({ type: "browser_error", operation, message: detail, at: now() });
    yield* publishBrowserState;
    return yield* asError(operation, cause);
  });

  const runBrowser = <A>(
    operation: string,
    action: string,
    fn: () => Promise<A>,
    detail?: (value: A) => string | undefined,
  ): Effect.Effect<A, TessBrowserError> =>
    lock.withPermits(1)(
      Effect.tryPromise({ try: fn, catch: (cause) => asError(operation, cause) }).pipe(
        Effect.tap((value) => markBrowserAction(action, detail?.(value))),
        Effect.tapError((error) => browserFailure(operation, error)),
      ),
    );

  const executeBrowserCommand = (
    command: TessBrowserCommandRequest,
  ): Effect.Effect<unknown, TessBrowserError> => {
    switch (command.action) {
      case "start":
        return runBrowser("start", "start", async () => {
          await browser.start();
          return { started: true, pid: browser.pid ?? null };
        });
      case "open":
        return runBrowser(
          "open",
          "open",
          async () => {
            await browser.start();
            if (command.newTab === true) {
              const tabId = await browser.newTab(command.url, {
                privateContext: command.privateContext === true,
              });
              return { tabId, url: command.url };
            }
            return browser.open(command.url);
          },
          () => command.url,
        );
      case "read":
        return runBrowser("read", "read", async () => {
          await browser.start();
          return browser.read(command.since === undefined ? {} : { since: command.since });
        });
      case "find":
        return runBrowser("find", "find", async () => {
          await browser.start();
          return browser.find(command.query);
        });
      case "click":
        return runBrowser(
          "click",
          "click",
          () => browser.click(command.ref),
          () => command.ref,
        );
      case "type":
        return runBrowser(
          "type",
          "type",
          () => browser.type(command.ref, command.text, { submit: command.submit === true }),
          () => command.ref,
        );
      case "scroll":
        return runBrowser("scroll", "scroll", () =>
          browser.scroll(command.direction, command.amount),
        );
      case "screenshot":
        return runBrowser("screenshot", "screenshot", async () => {
          await NodeFSP.mkdir(artifactDir, { recursive: true, mode: 0o700 });
          const path = NodePath.join(artifactDir, `screenshot-${NodeCrypto.randomUUID()}.png`);
          await NodeFSP.writeFile(path, await browser.screenshot());
          return { path };
        });
      case "switch_tab":
        return runBrowser(
          "switch_tab",
          "switch_tab",
          async () => {
            await browser.switchTab(command.tabId);
            return { tabId: command.tabId };
          },
          () => command.tabId,
        );
      case "close_tab":
        return runBrowser(
          "close_tab",
          "close_tab",
          async () => {
            await browser.closeTab(command.tabId);
            return { closed: true };
          },
          () => command.tabId,
        );
    }
  };

  const publishBoardRevision = getExcalidrawState.pipe(
    Effect.flatMap((state) =>
      publish({
        type: "excalidraw_revision",
        revision: state.revision,
        nodeCount: state.nodeCount,
        linkCount: state.linkCount,
        at: now(),
      }).pipe(Effect.andThen(publish({ type: "excalidraw_state", state }))),
    ),
    Effect.ignore,
  );

  const runDrawing = <A>(
    operation: string,
    fn: () => Promise<A>,
    after?: (value: A) => Effect.Effect<void>,
  ): Effect.Effect<A, TessBrowserError> =>
    lock.withPermits(1)(
      Effect.tryPromise({ try: fn, catch: (cause) => asError(operation, cause) }).pipe(
        Effect.tap((value) => (after ? after(value) : publishBoardRevision)),
        Effect.tapError((error) =>
          Effect.gen(function* () {
            yield* Ref.set(excalidrawError, error.detail);
            yield* publishExcalidrawState;
          }),
        ),
      ),
    );

  const executeExcalidrawCommand = (
    command: TessExcalidrawCommandRequest,
  ): Effect.Effect<unknown, TessBrowserError> => {
    switch (command.action) {
      case "start":
        return runDrawing(
          "excalidraw_start",
          () =>
            drawing.startBoard({
              title: command.title,
              theme: command.theme ?? "light",
              target: command.target ?? "local",
            }),
          () =>
            Ref.update(board, (current) => ({
              ...current,
              active: true,
              revision: 1,
              lastExportPaths: null,
              updatedAt: now(),
            })).pipe(Effect.andThen(publishBoardRevision)),
        );
      case "add_node":
        return runDrawing(
          "excalidraw_add_node",
          () =>
            drawing.addNode({
              id: command.id,
              label: command.label,
              kind: command.kind,
              ...(command.group === undefined ? {} : { group: command.group }),
            }),
          () =>
            Ref.update(board, (current) => ({
              ...current,
              revision: current.revision + 1,
              updatedAt: now(),
            })).pipe(Effect.andThen(publishBoardRevision)),
        );
      case "update_node":
        return runDrawing(
          "excalidraw_update_node",
          () =>
            drawing.updateNode({
              id: command.id,
              ...(command.label === undefined ? {} : { label: command.label }),
              ...(command.kind === undefined ? {} : { kind: command.kind }),
              ...(command.group === undefined ? {} : { group: command.group }),
            }),
          () =>
            Ref.update(board, (current) => ({
              ...current,
              revision: current.revision + 1,
              updatedAt: now(),
            })).pipe(Effect.andThen(publishBoardRevision)),
        );
      case "remove_node":
        return runDrawing(
          "excalidraw_remove_node",
          () => drawing.removeNode({ id: command.id }),
          () =>
            Ref.update(board, (current) => ({
              ...current,
              revision: current.revision + 1,
              updatedAt: now(),
            })).pipe(Effect.andThen(publishBoardRevision)),
        );
      case "connect":
        return runDrawing(
          "excalidraw_connect",
          () =>
            drawing.connect({
              from: command.from,
              to: command.to,
              ...(command.label === undefined ? {} : { label: command.label }),
            }),
          () =>
            Ref.update(board, (current) => ({
              ...current,
              revision: current.revision + 1,
              updatedAt: now(),
            })).pipe(Effect.andThen(publishBoardRevision)),
        );
      case "group":
        return runDrawing(
          "excalidraw_group",
          () =>
            drawing.groupNodes({ id: command.id, label: command.label, nodeIds: command.nodeIds }),
          () =>
            Ref.update(board, (current) => ({
              ...current,
              revision: current.revision + 1,
              updatedAt: now(),
            })).pipe(Effect.andThen(publishBoardRevision)),
        );
      case "export":
        return runDrawing(
          "excalidraw_export",
          () => drawing.export(),
          (paths) =>
            Ref.update(board, (current) => ({
              ...current,
              lastExportPaths: paths,
              updatedAt: now(),
            })).pipe(
              Effect.andThen(publish({ type: "excalidraw_exported", paths, at: now() })),
              Effect.andThen(publishBoardRevision),
            ),
        );
    }
  };

  const closeBrowser = lock.withPermits(1)(
    Effect.gen(function* () {
      const wasRunning = browser.pid !== undefined;
      yield* Effect.tryPromise({
        try: () => drawing.close(),
        catch: (cause) => asError("close_excalidraw", cause),
      }).pipe(Effect.ignore);
      yield* Effect.tryPromise({
        try: () => browser.close(),
        catch: (cause) => asError("close_browser", cause),
      });
      yield* publish({ type: "browser_closed", at: now() });
      yield* publishBrowserState;
      return { closed: wasRunning };
    }),
  );

  const closeExcalidraw = lock.withPermits(1)(
    Effect.gen(function* () {
      const current = yield* Ref.get(board);
      yield* Effect.tryPromise({
        try: () => drawing.close(),
        catch: (cause) => asError("close_excalidraw", cause),
      });
      yield* Ref.set(board, {
        active: false,
        revision: 0,
        lastExportPaths: null,
        updatedAt: now(),
      });
      yield* publish({ type: "excalidraw_closed", at: now() });
      yield* publishExcalidrawState;
      return { closed: current.active };
    }),
  );

  return TessBrowserService.of({
    browserState: getBrowserState,
    excalidrawState: getExcalidrawState,
    events: Stream.fromPubSub(events),
    executeBrowser: executeBrowserCommand,
    executeExcalidraw: executeExcalidrawCommand,
    closeBrowser,
    closeExcalidraw,
  });
});

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const root = `${config.stateDir}/tess`;
  const browserVisible = yield* Config.String("TESS_BROWSER_VISIBLE").pipe(
    Config.map((value) => value === "1"),
    Config.option,
    Config.map(Option.getOrElse(() => false)),
  );
  const chromiumExecutable = yield* Config.String("TESS_CHROMIUM").pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  );
  const browser = new TessBrowserManager({
    mode: browserVisible ? "visible" : "headless",
    stateRoot: `${root}/browser`,
    ...(chromiumExecutable === undefined ? {} : { executable: chromiumExecutable }),
  });
  const drawing = new ExcalidrawSkill(browser, `${root}/excalidraw-exports`);
  return yield* makeWithManager(browser, drawing, `${root}/browser-artifacts`);
});

export const layer = Layer.effect(TessBrowserService, make);
