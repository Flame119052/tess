import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FiberHandle from "effect/FiberHandle";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { findCheckoutCommitSha, normalizeFullCommitSha } from "@t3tools/shared/checkoutCommit";
import { msg } from "gt-i18n";

import * as ElectronDialog from "../electron/ElectronDialog.ts";
import {
  fetchCommitContainment,
  openDevFrontend,
  type ProxySource,
} from "../electron/FrontendServer.ts";
import { m } from "../i18n/messages.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import { resolveBuildCommitSha } from "./DesktopAppIdentity.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import { shouldAutoRestore, type CommitContainment } from "./DesktopCustomFrontendAutoRestore.ts";

type Selection = DesktopAppSettings.CustomFrontend;
type FrontendInput = { readonly server: string } | { readonly directory: string };

export interface CustomFrontendBadge {
  readonly label: string;
  readonly title?: string;
  readonly commitSha?: string;
}

export type CustomFrontendSource = (Required<ProxySource> | { readonly assetDirectory: string }) & {
  readonly badge?: CustomFrontendBadge;
};

export interface DesktopCustomFrontendDeps {
  readonly buildCommitSha?: Effect.Effect<Option.Option<string>>;
  readonly containsCommit?: (
    devCommitSha: string,
    buildCommitSha: string,
  ) => Effect.Effect<CommitContainment>;
}

function lastPathSegment(value: string): string {
  return (
    value
      .split(/[\\/]+/)
      .filter((segment) => segment.length > 0)
      .at(-1) ?? value
  );
}

/** Display info for the in-window badge: short label for the pill, full source as its title. */
export function customFrontendBadgeForSelection(selection: Selection): CustomFrontendBadge {
  const commitSha = selection.commitSha ? normalizeFullCommitSha(selection.commitSha) : undefined;
  if ("server" in selection) {
    const origin = selection.checkout ?? selection.server;
    let label = origin;
    try {
      label = new URL(origin).host || origin;
    } catch {
      label = origin;
    }
    return { label, title: origin, ...(commitSha ? { commitSha } : {}) };
  }
  const title = selection.checkout ?? selection.directory;
  return {
    label: lastPathSegment(title),
    title,
    ...(commitSha ? { commitSha } : {}),
  };
}

export class DesktopCustomFrontend extends Context.Service<
  DesktopCustomFrontend,
  {
    readonly current: () => CustomFrontendSource | undefined;
    readonly start: Effect.Effect<void>;
    readonly choose: (
      input: FrontendInput,
      approve: (candidate: Selection) => Effect.Effect<boolean>,
    ) => Effect.Effect<string | undefined>;
    readonly restore: Effect.Effect<void>;
    readonly onChange: (listener: () => void) => Effect.Effect<void, never, Scope.Scope>;
  }
>()("@t3tools/desktop/app/DesktopCustomFrontend") {}

const makeWith = Effect.fn("desktop.customFrontend.makeWith")(function* (
  deps: DesktopCustomFrontendDeps = {},
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const settings = yield* DesktopAppSettings.DesktopAppSettings;
  const dialog = yield* ElectronDialog.ElectronDialog;
  const window = yield* DesktopWindow.DesktopWindow;
  const environment = yield* Effect.serviceOption(DesktopEnvironment.DesktopEnvironment);
  const buildCommitShaEffect: Effect.Effect<Option.Option<string>> =
    deps.buildCommitSha ??
    (Option.isSome(environment)
      ? resolveBuildCommitSha().pipe(
          Effect.provideService(DesktopEnvironment.DesktopEnvironment, environment.value),
          Effect.provideService(FileSystem.FileSystem, fileSystem),
        )
      : Effect.succeedNone);
  const appVersion = Option.isSome(environment) ? environment.value.appVersion : undefined;
  const containsCommit = deps.containsCommit ?? fetchCommitContainment;
  const reload = window.runMainContentsCommand("forceReload");
  const watcher = yield* FiberHandle.make<void>();
  const switches = yield* Semaphore.make(1);
  const listeners = new Set<() => void>();
  let current: CustomFrontendSource | undefined;
  let activeSelection: Selection | undefined;
  // Set when startup auto-restores a stamped selection. Re-choosing that same commit in this
  // session pins it, so the one-line notice does not repeat on the next launch.
  let autoRestoredCommitSha: string | undefined;

  const notify = Effect.sync(() => {
    for (const listener of listeners) listener();
  });
  const onChange = (listener: () => void) =>
    Effect.acquireRelease(
      Effect.sync(() => listeners.add(listener)),
      () => Effect.sync(() => listeners.delete(listener)),
    ).pipe(Effect.asVoid);

  const stampSelection = (selection: Selection): Effect.Effect<Selection> =>
    "directory" in selection
      ? Effect.sync(() => findCheckoutCommitSha(selection.directory)).pipe(
          Effect.map(({ checkoutRoot, commitSha }): Selection => ({
            directory: selection.directory,
            checkout: checkoutRoot,
            ...(commitSha ? { commitSha } : {}),
            ...(selection.pinned === true ? { pinned: true } : {}),
          })),
        )
      : Effect.succeed(selection);

  const mergeStamp = (previous: Selection | undefined, fresh: Selection): Selection => {
    if (!previous) return fresh;
    const commitSha = fresh.commitSha ?? previous.commitSha;
    const checkout = fresh.checkout ?? previous.checkout;
    const stamped = {
      ...(commitSha ? { commitSha } : {}),
      ...(checkout ? { checkout } : {}),
      ...((fresh.pinned ?? previous.pinned) === true ? { pinned: true } : {}),
    };
    return "server" in fresh
      ? { server: fresh.server, publicKey: fresh.publicKey, ...stamped }
      : { directory: fresh.directory, ...stamped };
  };

  const openDirectory = Effect.fn("desktop.customFrontend.openDirectory")(
    function* (directory: string) {
      if (!path.isAbsolute(directory)) return;
      const assetDirectory = yield* fileSystem.realPath(directory);
      const index = path.join(assetDirectory, "index.html");
      // Every build rewrites index.html; reads never touch it. Windows reports NTFS
      // last-access updates as changes, so other files' events alone mean nothing.
      const indexVersion = Effect.gen(function* () {
        const resolved = yield* fileSystem.realPath(index);
        if (!resolved.startsWith(assetDirectory + path.sep)) return undefined;
        const info = yield* fileSystem.stat(resolved);
        if (info.type !== "File") return undefined;
        return `${Option.getOrUndefined(info.mtime)?.getTime()}:${info.size}`;
      }).pipe(Effect.orElseSucceed(() => undefined));
      let loadedVersion = yield* indexVersion;
      if (loadedVersion === undefined) return;

      // Some builds replace dist itself. Its old watcher follows the old inode.
      const replacements = fileSystem
        .watch(path.dirname(assetDirectory))
        .pipe(Stream.filter((event) => event.path === path.basename(assetDirectory)));
      const changes = fileSystem
        .watch(assetDirectory, { recursive: true })
        .pipe(Stream.catch(() => Stream.empty));
      return {
        source: { assetDirectory },
        selection: { directory: assetDirectory },
        cancel: Effect.void,
        watch: Stream.make(null).pipe(
          Stream.concat(replacements),
          Stream.switchMap((event) =>
            event === null ? changes : Stream.make(event).pipe(Stream.concat(changes)),
          ),
          Stream.debounce("300 millis"),
          Stream.filterEffect(() =>
            indexVersion.pipe(
              Effect.map((version) => {
                if (version === undefined || version === loadedVersion) return false;
                loadedVersion = version;
                return true;
              }),
            ),
          ),
          Stream.runForEach(() => reload),
          Effect.ignore,
          Effect.andThen(Effect.never),
        ),
      };
    },
    Effect.orElseSucceed(() => undefined),
  );

  type Opened = NonNullable<Effect.Success<ReturnType<typeof open>>>;
  // Untraced: both branches are traced operations of their own.
  const open = Effect.fnUntraced(function* (input: FrontendInput | Selection) {
    return "server" in input
      ? yield* openDevFrontend(input)
      : yield* openDirectory(input.directory);
  });

  // A restarted Vite gets a new instance id. Until the same checkout answers again,
  // requests fail against the old one and the window shows the unavailable page.
  // Untraced: it lives as long as the frontend; each reconnect gets its own span.
  const follow = Effect.fnUntraced(function* (opened: Opened) {
    let next = opened;
    for (;;) {
      yield* next.watch;
      let reopened: Opened | undefined;
      while (!(reopened = yield* open(next.selection))) yield* Effect.sleep("1 second");
      next = reopened;
      const selection = mergeStamp(activeSelection, yield* stampSelection(next.selection));
      yield* Effect.sync(() => {
        activeSelection = selection;
        current = { ...next.source, badge: customFrontendBadgeForSelection(selection) };
      }).pipe(
        Effect.andThen(notify),
        Effect.andThen(reload),
        switches.withPermits(1),
        Effect.onInterrupt(() => reopened.cancel),
        Effect.withSpan("desktop.customFrontend.reconnect"),
      );
    }
  });

  const activate = Effect.fn("desktop.customFrontend.activate")(function* (
    opened: Opened,
    selection?: Selection,
  ) {
    activeSelection = selection ?? opened.selection;
    current = { ...opened.source, badge: customFrontendBadgeForSelection(activeSelection) };
    yield* FiberHandle.run(watcher, follow(opened));
  });

  const autoRestoreAtStart = Effect.fn("desktop.customFrontend.autoRestoreAtStart")(function* (
    selection: Selection,
    buildCommitSha: string,
  ) {
    autoRestoredCommitSha = selection.commitSha;
    yield* Effect.logInfo(
      "Saved custom frontend is included in this build; restoring the bundled frontend.",
      { commitSha: selection.commitSha ?? null, buildCommitSha },
    );
    yield* dialog
      .showMessageBox({
        type: "info",
        message: m(
          msg`Your dev change is in nightly ${{ version: appVersion ?? buildCommitSha.slice(0, 7) }}; back on nightly`,
        ),
        buttons: [m(msg("OK"))],
      })
      .pipe(Effect.ignore);
    const saved = yield* settings.setCustomFrontend(null).pipe(Effect.isSuccess);
    yield* notify;
    if (!saved) {
      yield* dialog
        .showMessageBox({
          type: "warning",
          message: m(msg("Could not save the frontend preference")),
          buttons: [m(msg("OK"))],
        })
        .pipe(Effect.ignore);
    }
  });

  const start = Effect.gen(function* () {
    const saved = (yield* settings.get).customFrontend;
    if (!saved) return;
    const next = yield* open(saved);
    if (!next) return;
    // A saved directory must still resolve to the path approved by the user.
    if (
      "directory" in saved &&
      "assetDirectory" in next.source &&
      saved.directory !== next.source.assetDirectory
    )
      return;
    // Refresh the stamp from the checkout as it is now, so the badge and the auto-restore
    // decision describe the code that is about to load, not the code approved earlier.
    const selection = mergeStamp(saved, yield* stampSelection(next.selection));
    const stampChanged =
      selection.commitSha !== saved.commitSha ||
      selection.checkout !== saved.checkout ||
      selection.pinned !== saved.pinned ||
      ("server" in selection && "server" in saved
        ? selection.server !== saved.server || selection.publicKey !== saved.publicKey
        : "directory" in selection &&
          "directory" in saved &&
          selection.directory !== saved.directory);
    if (stampChanged) {
      yield* settings.setCustomFrontend(selection).pipe(Effect.ignore);
    }
    const buildCommitSha = Option.getOrUndefined(yield* buildCommitShaEffect);
    const containment =
      selection.commitSha && buildCommitSha
        ? selection.commitSha === buildCommitSha
          ? "contains"
          : yield* containsCommit(selection.commitSha, buildCommitSha)
        : "unknown";
    if (
      buildCommitSha &&
      shouldAutoRestore({
        commitSha: selection.commitSha,
        pinned: selection.pinned === true,
        buildCommitSha,
        containment,
      })
    ) {
      yield* autoRestoreAtStart(selection, buildCommitSha);
      return;
    }
    yield* activate(next, selection);
    // The window may already have loaded the bundle while the saved server answered.
    yield* reload;
  }).pipe(switches.withPermits(1));

  const choose = Effect.fn("desktop.customFrontend.choose")(
    function* (input: FrontendInput, approve: (candidate: Selection) => Effect.Effect<boolean>) {
      const next = yield* Effect.acquireRelease(
        open(input),
        (candidate) => (candidate && candidate.source !== current ? candidate.cancel : Effect.void),
        { interruptible: true },
      );
      if (!next) {
        return "server" in input
          ? m(
              msg(
                "Enter the root URL of a running Tess development server on this device, your LAN or your tailnet.",
              ),
            )
          : m(msg("Enter the full path to a build folder containing index.html."));
      }
      if (!(yield* approve(next.selection))) return;
      return yield* Effect.gen(function* () {
        const stamped = yield* stampSelection(next.selection);
        // Back to the custom frontend after a startup auto-restore: pin this commit so the
        // next launch keeps it instead of showing the notice again.
        const selection =
          stamped.commitSha && stamped.commitSha === autoRestoredCommitSha
            ? { ...stamped, pinned: true as const }
            : stamped;
        const saved = yield* settings.setCustomFrontend(selection).pipe(Effect.isSuccess);
        if (!saved) return m(msg("Could not save the frontend preference"));
        yield* activate(next, selection);
        yield* notify;
        yield* reload;
      }).pipe(Effect.uninterruptible);
    },
    Effect.scoped,
    switches.withPermits(1),
  );

  const restore = Effect.gen(function* () {
    // Recovery must work even when the settings file has become unwritable.
    if (current) {
      current = undefined;
      activeSelection = undefined;
      yield* FiberHandle.clear(watcher);
      yield* reload;
    }
    const saved = yield* settings.setCustomFrontend(null).pipe(Effect.isSuccess);
    yield* notify;
    if (!saved) {
      yield* dialog
        .showMessageBox({
          type: "warning",
          message: m(msg("Could not save the frontend preference")),
          buttons: [m(msg("OK"))],
        })
        .pipe(Effect.ignore);
    }
  }).pipe(switches.withPermits(1), Effect.withSpan("desktop.customFrontend.restore"));

  return DesktopCustomFrontend.of({ current: () => current, start, choose, restore, onChange });
});

export const layer = Layer.effect(DesktopCustomFrontend, makeWith());

export const layerTest = (deps: DesktopCustomFrontendDeps = {}) =>
  Layer.effect(DesktopCustomFrontend, makeWith(deps));
