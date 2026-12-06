import type { TessHomeStatus, TessRsiArtifact, TessTidyAction } from "@t3tools/contracts";
import { TessHome, TessHomeRefusal, type GuardContext, type HomeFile } from "@t3tools/tess-kernel";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../../config.ts";
import { evaluateFileAllowlist } from "../rsi/TessRsiSafety.ts";
import { TessMindService } from "../mind/TessMindService.ts";
import { TessKernelService } from "../TessKernelService.ts";
import { TessPrivacyService, type TessEraseTarget } from "../TessPrivacyService.ts";

export class TessHomeError extends Schema.TaggedError<TessHomeError>()("TessHomeError", {
  code: Schema.Literals(["refused", "failed"]),
  detail: Schema.String,
}) {
  override get message() {
    return this.detail;
  }
}

export interface ScratchTask {
  readonly title: string;
  readonly description?: string;
}

export interface HomeProposal {
  readonly id: string;
  readonly title: string;
  readonly artifact: TessRsiArtifact;
}

const prettyJson = (text: string) => {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
};

/** Where an approved artifact lives in the repo. Only these files ever change through RSI. */
const artifactFiles = (artifact: TessRsiArtifact): HomeFile[] =>
  artifact.kind === "tool-description"
    ? [{ path: `tools/${artifact.toolName}.md`, content: `${artifact.after.trim()}\n` }]
    : [{ path: "mind/policy.json", content: `${prettyJson(artifact.after)}\n` }];

export class TessHomeService extends Context.Service<
  TessHomeService,
  {
    readonly root: string;
    readonly status: Effect.Effect<TessHomeStatus, TessHomeError>;
    readonly propose: (proposal: HomeProposal) => Effect.Effect<void, TessHomeError>;
    readonly accept: (proposal: HomeProposal) => Effect.Effect<string, TessHomeError>;
    readonly reject: (proposalId: string) => Effect.Effect<void, TessHomeError>;
    readonly revert: (proposal: HomeProposal) => Effect.Effect<string | null, TessHomeError>;
    /** The folder a one-off delegated task should work in; locked to `pid` until finished. */
    readonly resolveScratchTarget: (
      task: ScratchTask,
      pid?: number,
    ) => Effect.Effect<
      { readonly path: string; readonly topic: string; readonly reused: boolean },
      TessHomeError
    >;
    readonly finishScratchTask: (input: {
      readonly path: string;
      readonly summary: string;
    }) => Effect.Effect<ReadonlyArray<TessTidyAction>, TessHomeError>;
    readonly tidy: Effect.Effect<ReadonlyArray<TessTidyAction>, TessHomeError>;
    readonly restore: (actionId: string) => Effect.Effect<TessTidyAction, TessHomeError>;
    readonly previewErase: (target: TessEraseTarget) => Effect.Effect<number, TessHomeError>;
    readonly erase: (target: TessEraseTarget) => Effect.Effect<number, TessHomeError>;
  }
>()("t3/tess/home/TessHomeService") {}

const toError = (cause: unknown) =>
  cause instanceof TessHomeRefusal
    ? new TessHomeError({ code: "refused", detail: cause.message })
    : new TessHomeError({
        code: "failed",
        detail: cause instanceof Error ? cause.message : String(cause),
      });

const eraseRange = (target: TessEraseTarget) => ({
  tokens: target.tokens,
  ...(target.from !== undefined && target.to !== undefined
    ? { from: Date.parse(target.from), to: Date.parse(target.to) }
    : {}),
});

export const make = Effect.fn("TessHomeService.make")(function* (input: {
  readonly root: string;
  readonly stateDir: string;
}) {
  const path = yield* Path.Path;
  const kernel = yield* Effect.serviceOption(TessKernelService);
  const mind = yield* Effect.serviceOption(TessMindService);
  const home = new TessHome(input.root, {
    erasedHashesPath: path.join(input.stateDir, "tess", "home", "erased-token-hashes.json"),
  });
  const sync = <A>(f: () => A) => Effect.try({ try: f, catch: toError });
  // Created on first run; a failure here only leaves the home for the next start to create.
  yield* sync(() => home.ensure()).pipe(
    Effect.catchTags({ TessHomeError: (error) => Effect.logWarning(error.detail) }),
  );

  const guardContext = Effect.gen(function* () {
    const memoryTexts = Option.isSome(kernel)
      ? yield* kernel.value
          .run((stores) => stores.memory.exportAll().map((m) => m.text))
          .pipe(Effect.orElseSucceed((): string[] => []))
      : [];
    return { memoryTexts, erasedTokenHashes: home.erasedHashes() } satisfies GuardContext;
  });

  // Tidy steps also go in the mind's review journal; rolling an entry back restores its moves.
  if (Option.isSome(mind)) {
    yield* mind.value
      .run((stores) =>
        stores.reviews.register("scratch", {
          revert: (refId) => {
            for (const id of refId.split(",").toReversed()) {
              try {
                home.restore(id);
              } catch {
                continue;
              }
            }
          },
        }),
      )
      .pipe(Effect.ignore);
  }
  const review = (actions: ReadonlyArray<TessTidyAction>, label: string) => {
    const undoable = actions.filter((a) => a.kind !== "purge" && a.kind !== "restore");
    if (Option.isNone(mind) || undoable.length === 0) return Effect.succeed(actions);
    const counts = new Map<string, number>();
    for (const a of undoable) counts.set(a.kind, (counts.get(a.kind) ?? 0) + 1);
    return mind.value
      .run((stores) =>
        stores.reviews.record({
          system: "scratch",
          refId: undoable.map((a) => a.id).join(","),
          summary: `${label}: ${[...counts].map(([kind, n]) => `${n} ${kind}`).join(", ")}`,
          evidence: undoable.map((a) => `${a.kind} ${a.from}${a.to ? ` → ${a.to}` : ""}`),
          actor: "dream",
          status: "applied",
        }),
      )
      .pipe(Effect.ignore, Effect.as(actions));
  };

  // The RSI edit allowlist, enforced on absolute paths inside this repo.
  const checkAllowlist = (proposal: HomeProposal) => {
    const allowlist = ["skills", "playbooks", "persona", "tools", "mind"].map(
      (dir) => `${path.join(home.root, dir)}/`,
    );
    const files = artifactFiles(proposal.artifact);
    const reasons = files.flatMap(
      (file) =>
        evaluateFileAllowlist({ filePath: path.join(home.root, file.path), allowlist }).reasons,
    );
    return reasons.length > 0
      ? Effect.fail(new TessHomeError({ code: "refused", detail: reasons.join("; ") }))
      : Effect.succeed(files);
  };

  return TessHomeService.of({
    root: home.root,
    status: Effect.suspend(() =>
      sync(() => ({
        root: home.root,
        created: home.created,
        pendingProposals: home.pendingBranches(),
        history: home.history(),
        scratch: home.listScratch(),
        tidyLog: home.journal().slice(0, 100),
      })),
    ),
    propose: Effect.fn("TessHomeService.propose")(function* (proposal) {
      const files = yield* checkAllowlist(proposal);
      const context = yield* guardContext;
      yield* sync(() => home.propose({ ...proposal, files, context }));
    }),
    accept: Effect.fn("TessHomeService.accept")(function* (proposal) {
      const files = yield* checkAllowlist(proposal);
      const context = yield* guardContext;
      return yield* sync(() => home.accept({ ...proposal, files, context }));
    }),
    reject: Effect.fn("TessHomeService.reject")((proposalId) =>
      sync(() => home.reject(proposalId)),
    ),
    revert: Effect.fn("TessHomeService.revert")((proposal) =>
      sync(() =>
        home.revert(
          proposal.id,
          artifactFiles({ ...proposal.artifact, after: proposal.artifact.before }),
        ),
      ),
    ),
    resolveScratchTarget: Effect.fn("TessHomeService.resolveScratchTarget")(
      (task, pid = process.pid) => sync(() => home.resolveScratchTarget(task, pid)),
    ),
    finishScratchTask: Effect.fn("TessHomeService.finishScratchTask")((task) =>
      sync(() => home.finishScratchTask(task)).pipe(
        Effect.flatMap((actions) => review(actions, "Cleaned up after a task")),
      ),
    ),
    tidy: Effect.suspend(() => sync(() => home.tidy())).pipe(
      Effect.flatMap((actions) => review(actions, "Tidied scratch")),
    ),
    restore: Effect.fn("TessHomeService.restore")((actionId) => sync(() => home.restore(actionId))),
    previewErase: Effect.fn("TessHomeService.previewErase")((target) =>
      sync(() => home.previewErase(eraseRange(target))),
    ),
    erase: Effect.fn("TessHomeService.erase")((target) =>
      sync(() => {
        home.rememberErased(target.tokens);
        return home.erase(eraseRange(target));
      }),
    ),
  });
});

/** `~/Tess` for the real install; a folder inside any other base dir, so dev never touches it. */
export const layer = Layer.effect(
  TessHomeService,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    const override = yield* Config.String("T3_TESS_HOME").pipe(Config.option);
    const userHome = yield* Config.String("HOME").pipe(Config.withDefault(""));
    const realInstall =
      userHome !== "" &&
      [".tess", ".t3"].some((name) => path.resolve(config.baseDir) === path.join(userHome, name));
    const root = Option.getOrElse(override, () =>
      realInstall ? path.join(userHome, "Tess") : path.join(config.baseDir, "tess-home"),
    );
    return yield* make({ root, stateDir: config.stateDir });
  }),
);

const STORE_ID = "tess_scratch";
const LABEL = "Tess's scratch folders and tidy journal";

/** Scratch can hold anything a delegated task touched, so incidents are erased from it too. */
export const layerPrivacyEraser = Layer.effectDiscard(
  Effect.gen(function* () {
    const privacy = yield* TessPrivacyService;
    const home = yield* TessHomeService;
    yield* privacy.registerEraser({
      id: STORE_ID,
      label: LABEL,
      preview: (target) =>
        home.previewErase(target).pipe(
          Effect.orElseSucceed(() => 0),
          Effect.map((itemCount) => ({
            storeId: STORE_ID,
            label: LABEL,
            itemCount,
            detail: "Scratch files naming the incident or written during it, and journal lines",
          })),
        ),
      erase: (target) =>
        home.erase(target).pipe(
          Effect.orElseSucceed(() => 0),
          Effect.map((itemCount) => ({
            storeId: STORE_ID,
            label: LABEL,
            itemCount,
            detail: `Deleted ${itemCount} scratch files and journal lines outright, trash included`,
          })),
        ),
      verify: (target) =>
        home.previewErase(target).pipe(
          Effect.orElseSucceed(() => -1),
          Effect.map((left) => ({
            storeId: STORE_ID,
            passed: left === 0,
            detail:
              left === 0
                ? "No scratch file holds the incident"
                : `${left} scratch items still match`,
          })),
        ),
    });
  }),
);
