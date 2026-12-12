import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Duration from "effect/Duration";
import * as Ref from "effect/Ref";
import * as Hex from "effect/encoding/Hex";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as VcsProcess from "../vcs/VcsProcess.ts";

const CLOUD_WORKFLOW = "machine-cloud-build.yml";
export const CLOUD_ENVIRONMENT_LABEL = "GitHub Actions";

export type CloudProfile = "check" | "tests" | "build";

/** The profile a delegated task's wording asks the cloud lane for. */
export const cloudProfileForTask = (task: string): CloudProfile => {
  const text = task.toLowerCase();
  if (/\btests?\b|test suite|run tests/.test(text)) return "tests";
  if (/\bbuild\b/.test(text)) return "build";
  return "check";
};

export class CloudBuildError extends Schema.TaggedError<CloudBuildError>()("CloudBuildError", {
  message: Schema.String,
}) {}

const RunList = Schema.Struct({
  databaseId: Schema.Number,
  displayTitle: Schema.String,
  url: Schema.String,
  status: Schema.String,
  headBranch: Schema.String,
  headSha: Schema.String,
  event: Schema.String,
  workflowName: Schema.String,
});
const RunView = Schema.Struct({
  status: Schema.String,
  conclusion: Schema.NullOr(Schema.String),
  url: Schema.String,
});
const CloudResult = Schema.Struct({
  conclusion: Schema.String,
  payloadSha256: Schema.String,
  commit: Schema.String,
  profile: Schema.String,
});

const decodeRunsJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Array(RunList)));
const decodeRunJson = Schema.decodeEffect(Schema.fromJsonString(RunView));
const decodeResultJson = Schema.decodeEffect(Schema.fromJsonString(CloudResult));

const RepoView = Schema.Struct({
  nameWithOwner: Schema.String,
  defaultBranchRef: Schema.Struct({ name: Schema.String }),
});
const decodeRepoJson = Schema.decodeEffect(Schema.fromJsonString(RepoView));

/** Only the default branch may supply the workflow that checks out the requested commit. */
export class CloudBuildService extends Context.Service<
  CloudBuildService,
  {
    /**
     * Preflight for a dispatch, based only on GitHub's own answers: the
     * commit must already be pushed (reachable in the repository), and the
     * workflow file at that commit must be byte-identical to the trusted
     * default branch's copy. Returns that copy's sha256 pin.
     */
    readonly prepare: (input: {
      readonly repoDir: string;
      readonly commit: string;
    }) => Effect.Effect<
      { readonly workflowSha256: string; readonly defaultBranch: string },
      CloudBuildError
    >;
    readonly dispatch: (input: {
      readonly repoDir: string;
      readonly commit: string;
      readonly profile: CloudProfile;
      readonly workflowSha256: string;
      /**
       * Caller-chosen run attribution id, made unique per logical request
       * (for example a short hash of the caller's idempotency key) so a
       * retry can find the same run. Generated when omitted. Never free
       * text or caller data: a narrow token only.
       */
      readonly requestId?: string | undefined;
    }) => Effect.Effect<{ readonly runId: number; readonly url: string }, CloudBuildError>;
    /** Cancels a dispatched run; the waiter polling it stops with the task. */
    readonly cancel: (runId: number, repoDir: string) => Effect.Effect<void, CloudBuildError>;
    readonly awaitResult: (
      runId: number,
      options: {
        readonly timeoutMs: number;
        readonly repoDir: string;
        /**
         * The commit/profile this run was dispatched for, when the caller
         * knows them (for example after a restart, when this service no
         * longer remembers the dispatch). A run dispatched through this
         * service instance is bound to its dispatch either way.
         */
        readonly expectedCommit?: string | undefined;
        readonly expectedProfile?: CloudProfile | undefined;
      },
    ) => Effect.Effect<
      {
        readonly conclusion: "success" | "failure" | "timed_out" | "unknown";
        readonly url: string;
        readonly summary: string;
        /** Download-integrity check only: the artifact matches its own payload hash. Never the pass/fail bit. */
        readonly verified: boolean;
      },
      CloudBuildError
    >;
  }
>()("t3/peer/CloudBuildService") {}

const make = Effect.gen(function* () {
  const processes = yield* VcsProcess.VcsProcess;
  const fileSystem = yield* FileSystem.FileSystem;
  const pathSvc = yield* Path.Path;
  const digestSvc = yield* Digest.Digest;
  const config = yield* ServerConfig.ServerConfig;
  const random = yield* SecureRandom.SecureRandom;

  const fail = (message: string) => new CloudBuildError({ message });

  const PROFILES: ReadonlyArray<CloudProfile> = ["check", "tests", "build"];
  // GitHub's run is found by the request id in its title; the id is the
  // attribution key, so it stays a narrow token, never free text.
  const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;
  // runId -> what this instance dispatched it for. The artifact is only
  // verified delivery for a run when it names this commit and profile.
  const dispatchedByRunId = new Map<
    number,
    { readonly commit: string; readonly profile: CloudProfile }
  >();

  const validRef = (ref: string): boolean =>
    ref.length > 0 &&
    ref.length <= 255 &&
    !ref.startsWith("-") &&
    !ref.startsWith("/") &&
    !ref.endsWith("/") &&
    !ref.endsWith(".") &&
    !ref.includes("..") &&
    !ref.includes("@{") &&
    [...ref].every((character) => {
      const code = character.codePointAt(0) ?? 0;
      return code > 32 && code !== 127;
    });

  const gh = Effect.fn("CloudBuildService.gh")(function* (
    args: ReadonlyArray<string>,
    cwd: string,
  ) {
    const result = yield* processes
      .run({
        operation: "CloudBuild",
        command: "gh",
        cwd,
        args,
        timeoutMs: 120_000,
      })
      .pipe(Effect.mapError((error) => fail(`gh ${args[0] ?? ""} failed: ${String(error)}`)));
    return result.stdout;
  });

  const repoView = Effect.fn("CloudBuildService.repoView")(function* (repoDir: string) {
    const text = yield* gh(["repo", "view", "--json", "nameWithOwner,defaultBranchRef"], repoDir);
    const view = yield* decodeRepoJson(text).pipe(
      Effect.mapError(() => fail("could not read the repository from gh")),
    );
    if (
      !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(view.nameWithOwner) ||
      !validRef(view.defaultBranchRef.name)
    ) {
      return yield* fail("GitHub reported an unusable repository or default branch");
    }
    return view;
  });

  const workflowTextAt = Effect.fn("CloudBuildService.workflowTextAt")(function* (
    nameWithOwner: string,
    ref: string,
    repoDir: string,
  ) {
    const path = `.github/workflows/${CLOUD_WORKFLOW}`;
    return yield* gh(
      [
        "api",
        `repos/${nameWithOwner}/contents/${path}?ref=${ref}`,
        "-H",
        "Accept: application/vnd.github.raw+json",
      ],
      repoDir,
    );
  });

  /**
   * One run-list read, as an Option: none means the read itself failed,
   * which callers must treat as uncertain discovery — never as "no runs".
   */
  const listRuns = Effect.fn("CloudBuildService.listRuns")(function* (repoDir: string) {
    const listed = yield* gh(
      [
        "run",
        "list",
        "--workflow",
        CLOUD_WORKFLOW,
        "--limit",
        "100",
        "--json",
        "databaseId,displayTitle,url,status,headBranch,headSha,event,workflowName",
      ],
      repoDir,
    ).pipe(Effect.option);
    if (Option.isNone(listed)) return Option.none<ReadonlyArray<typeof RunList.Type>>();
    return yield* decodeRunsJson(listed.value).pipe(Effect.option);
  });

  const prepare: CloudBuildService["Service"]["prepare"] = Effect.fn("CloudBuildService.prepare")(
    function* (input) {
      if (!/^[0-9a-f]{40}$/.test(input.commit)) {
        return yield* fail(`invalid commit for a cloud run: ${input.commit}`);
      }
      const view = yield* repoView(input.repoDir);
      const branch = view.defaultBranchRef.name;
      const pushed = yield* gh(
        ["api", `repos/${view.nameWithOwner}/commits/${input.commit}`, "--jq", ".sha"],
        input.repoDir,
      ).pipe(Effect.orElseSucceed(() => ""));
      if (pushed.trim() !== input.commit) {
        return yield* fail(
          `commit ${input.commit} is not pushed to ${view.nameWithOwner} yet; a cloud run can only build commits GitHub already has`,
        );
      }
      const trusted = yield* workflowTextAt(view.nameWithOwner, branch, input.repoDir);
      if (trusted === "" || !trusted.includes("workflow_dispatch")) {
        return yield* fail(
          `the default branch of ${view.nameWithOwner} has no usable ${CLOUD_WORKFLOW} to run`,
        );
      }
      const atCommit = yield* workflowTextAt(view.nameWithOwner, input.commit, input.repoDir).pipe(
        Effect.orElseSucceed(() => ""),
      );
      if (atCommit !== trusted) {
        return yield* fail(
          `the workflow file at commit ${input.commit} differs from the trusted default-branch workflow; refusing to run it`,
        );
      }
      const workflowSha256 = yield* digestSvc
        .digest(Digest.sha256, new TextEncoder().encode(trusted))
        .pipe(
          Effect.map((digest) => Hex.encode(digest)),
          Effect.orElseSucceed(() => ""),
        );
      if (workflowSha256 === "") {
        return yield* fail("the trusted workflow digest could not be computed here");
      }
      return { workflowSha256, defaultBranch: branch };
    },
  );

  const dispatch: CloudBuildService["Service"]["dispatch"] = Effect.fn(
    "CloudBuildService.dispatch",
  )(function* (input) {
    // Fail before dispatching: a malformed commit, profile, pin or ref
    // would otherwise become a real GitHub run that can only fail.
    if (!/^[0-9a-f]{40}$/.test(input.commit)) {
      return yield* fail(`invalid commit for a cloud run: ${input.commit}`);
    }
    if (!PROFILES.includes(input.profile)) {
      return yield* fail(`invalid profile for a cloud run: ${input.profile}`);
    }
    if (!/^[0-9a-f]{64}$/.test(input.workflowSha256)) {
      return yield* fail("invalid workflow sha256 for a cloud run");
    }
    if (input.requestId !== undefined && !REQUEST_ID.test(input.requestId)) {
      return yield* fail(`invalid request id for a cloud run: ${input.requestId}`);
    }
    const requestId = input.requestId ?? (yield* random.uuidV4());
    // Always the trusted default branch's workflow definition. The commit
    // being built is a workflow input the checked-out step resolves by
    // exact SHA, so a non-default branch needs no branch dispatch.
    const ref = (yield* repoView(input.repoDir)).defaultBranchRef.name;
    // A crash can leave a dispatched run without a task. Reuse only one exact, trusted match.
    if (input.requestId !== undefined) {
      const runs = yield* listRuns(input.repoDir);
      if (Option.isNone(runs)) {
        return yield* fail(
          `could not check for an existing cloud run for request ${requestId}; refusing to dispatch a duplicate`,
        );
      }
      const exact = runs.value.filter((run) => run.displayTitle === `cloud ${requestId}`);
      if (exact.length > 1) {
        return yield* fail(
          `multiple cloud runs already exist for request ${requestId}; refusing to guess which one is yours or dispatch another`,
        );
      }
      const prior = exact[0];
      if (prior !== undefined) {
        if (
          prior.headBranch !== ref ||
          prior.event !== "workflow_dispatch" ||
          prior.workflowName !== "machine-cloud-build"
        ) {
          return yield* fail(
            `an existing cloud run for request ${requestId} is not bound to the trusted default-branch workflow; refusing to reuse or duplicate it`,
          );
        }
        dispatchedByRunId.set(prior.databaseId, {
          commit: input.commit,
          profile: input.profile,
        });
        return { runId: prior.databaseId, url: prior.url };
      }
    }
    yield* gh(
      [
        "workflow",
        "run",
        CLOUD_WORKFLOW,
        "--ref",
        ref,
        "-f",
        `commit=${input.commit}`,
        "-f",
        `profile=${input.profile}`,
        "-f",
        `workflow_sha256=${input.workflowSha256}`,
        "-f",
        `request_id=${requestId}`,
      ],
      input.repoDir,
    );
    // Run listings lag dispatch, and several requests can share a commit.
    let found: { readonly databaseId: number; readonly url: string } | undefined;
    for (let attempt = 0; attempt < 20 && found === undefined; attempt++) {
      const runs = yield* listRuns(input.repoDir);
      if (Option.isSome(runs)) {
        const exact = runs.value.filter(
          (candidate) => candidate.displayTitle === `cloud ${requestId}`,
        );
        if (exact.length > 1) {
          return yield* fail(
            `multiple cloud runs appeared for request ${requestId}; refusing to guess which one is yours`,
          );
        }
        found = exact[0];
      }
      if (found === undefined && attempt < 19) yield* Effect.sleep("3 seconds");
    }
    if (found === undefined) {
      return yield* fail(
        `no cloud run for request ${requestId} appeared; find it on GitHub by the title "cloud ${requestId}"`,
      );
    }
    dispatchedByRunId.set(found.databaseId, {
      commit: input.commit,
      profile: input.profile,
    });
    return { runId: found.databaseId, url: found.url };
  });

  const awaitResult: CloudBuildService["Service"]["awaitResult"] = Effect.fn(
    "CloudBuildService.awaitResult",
  )(function* (runId, options) {
    const fs = fileSystem;
    const path = pathSvc;
    const workDir = path.join(config.stateDir, "compute", "cloud", String(runId));
    const view = (cwd: string) =>
      gh(["run", "view", String(runId), "--json", "status,conclusion,url"], cwd).pipe(
        Effect.flatMap((text) =>
          decodeRunJson(text).pipe(Effect.mapError(() => fail("could not read the run from gh"))),
        ),
      );
    // The repo dir anchors gh's repo discovery; the run's own checkout on
    // the runner is what the result describes.
    const cwd = options.repoDir;
    const lastUrl = yield* Ref.make("");
    const poll = Effect.gen(function* () {
      let current = yield* view(cwd);
      yield* Ref.set(lastUrl, current.url);
      let elapsedMs = 0;
      while (current.status !== "completed") {
        if (elapsedMs >= options.timeoutMs) return { timedOut: true as const, current };
        const sleptMs = Math.min(10_000, options.timeoutMs - elapsedMs);
        yield* Effect.sleep(Duration.millis(sleptMs));
        elapsedMs += sleptMs;
        current = yield* view(cwd);
        yield* Ref.set(lastUrl, current.url);
      }
      return { timedOut: false as const, current };
    });
    // The counted budget ends the wait deterministically; the clock timeout
    // is the backstop for a gh call that itself takes the time.
    const polled = yield* options.timeoutMs > 0
      ? poll.pipe(Effect.timeout(options.timeoutMs), Effect.option)
      : poll.pipe(Effect.option);
    const timedOut = Effect.fn("CloudBuildService.timedOut")(function* (url: string) {
      // Nobody scans this run again after a timeout, so cancel it instead
      // of leaving it burning runner time to the workflow's own timeout.
      yield* gh(["run", "cancel", String(runId)], cwd).pipe(Effect.ignore);
      yield* fs.remove(workDir, { recursive: true, force: true }).pipe(Effect.ignore);
      return {
        conclusion: "timed_out" as const,
        url,
        summary: `Cloud run ${runId} did not finish within ${Math.round(options.timeoutMs / 60_000)} minutes; cancelled on GitHub so it does not keep burning runner time.`,
        verified: false,
      };
    });
    if (Option.isNone(polled)) {
      return yield* timedOut(yield* Ref.get(lastUrl));
    }
    if (polled.value.timedOut) {
      return yield* timedOut(polled.value.current.url);
    }
    const current = polled.value.current;
    const conclusion =
      current.conclusion === "success"
        ? ("success" as const)
        : current.conclusion === null
          ? ("unknown" as const)
          : ("failure" as const);
    const outcome = yield* Effect.gen(function* () {
      yield* fs
        .makeDirectory(workDir, { recursive: true })
        .pipe(Effect.orElseSucceed(() => undefined));
      const downloaded = yield* gh(
        ["run", "download", String(runId), "--name", "cloud-result", "--dir", workDir],
        cwd,
      ).pipe(Effect.option);
      if (Option.isNone(downloaded)) {
        return {
          conclusion,
          url: current.url,
          summary: `Cloud run ${conclusion} (${current.url}); its result artifact could not be verified here.`,
          verified: false,
        };
      }
      const resultText = yield* fs
        .readFileString(path.join(workDir, "result.json"))
        .pipe(Effect.orElseSucceed(() => null));
      const logs = yield* fs
        .readFile(path.join(workDir, "logs.txt"))
        .pipe(Effect.orElseSucceed(() => null));
      if (resultText === null || logs === null) {
        return {
          conclusion,
          url: current.url,
          summary: `Cloud run ${conclusion} (${current.url}); its result artifact was incomplete.`,
          verified: false,
        };
      }
      const result = yield* decodeResultJson(resultText).pipe(Effect.orElseSucceed(() => null));
      const digestHex = yield* digestSvc.digest(Digest.sha256, logs).pipe(
        Effect.map((digest) => Hex.encode(digest)),
        Effect.orElseSucceed(() => ""),
      );
      const expected = dispatchedByRunId.get(runId);
      const expectedCommit = options.expectedCommit ?? expected?.commit;
      const expectedProfile = options.expectedProfile ?? expected?.profile;
      const digestOk = result !== null && digestHex !== "" && result.payloadSha256 === digestHex;
      const attributionOk =
        result !== null &&
        (expectedCommit === undefined || result.commit === expectedCommit) &&
        (expectedProfile === undefined || result.profile === expectedProfile);
      const verified = digestOk && attributionOk;
      const tail = new TextDecoder().decode(logs).trim().split("\n").slice(-20).join("\n");
      return {
        conclusion,
        url: current.url,
        summary: verified
          ? `Cloud ${result!.profile} at ${result!.commit.slice(0, 12)}: ${conclusion} (GitHub's run conclusion; artifact digest checked as a download check only).\n${tail}`
          : !attributionOk
            ? `Cloud run ${conclusion} (${current.url}); its result artifact is for a different commit or profile than the one dispatched here, so its log tail is not shown.`
            : `Cloud run ${conclusion} (${current.url}); artifact digest did not verify, so its log tail is not shown.`,
        verified,
      };
    }).pipe(
      Effect.ensuring(fs.remove(workDir, { recursive: true, force: true }).pipe(Effect.ignore)),
    );
    return outcome;
  });

  const cancel: CloudBuildService["Service"]["cancel"] = Effect.fn("CloudBuildService.cancel")(
    function* (runId, repoDir) {
      // gh discovers the repo from its cwd; an empty one can only fail.
      if (repoDir.trim() === "") {
        return yield* fail(`cannot cancel cloud run ${runId} without the repo directory`);
      }
      yield* gh(["run", "cancel", String(runId)], repoDir).pipe(Effect.asVoid);
    },
  );

  return CloudBuildService.of({ prepare, dispatch, cancel, awaitResult });
});

export const layer = Layer.effect(CloudBuildService, make);
