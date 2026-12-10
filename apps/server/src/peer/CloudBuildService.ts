import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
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

export const CLOUD_WORKFLOW = "machine-cloud-build.yml";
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

/**
 * GitHub Actions as one compute machine: dispatch the cloud workflow at an
 * exact commit (with this workflow file's digest pinned), wait for it, and
 * verify the result artifact's payload digest before trusting its summary.
 * The `gh` CLI is the only door; its absence fails the dispatch loudly.
 */
export class CloudBuildService extends Context.Service<
  CloudBuildService,
  {
    readonly dispatch: (input: {
      readonly repoDir: string;
      readonly commit: string;
      readonly profile: CloudProfile;
      readonly workflowSha256: string;
    }) => Effect.Effect<{ readonly runId: number; readonly url: string }, CloudBuildError>;
    /** Cancels a dispatched run; the waiter polling it stops with the task. */
    readonly cancel: (runId: number, repoDir: string) => Effect.Effect<void, CloudBuildError>;
    readonly awaitResult: (
      runId: number,
      options: { readonly timeoutMs: number; readonly repoDir: string },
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

  const dispatch: CloudBuildService["Service"]["dispatch"] = Effect.fn(
    "CloudBuildService.dispatch",
  )(function* (input) {
    const requestId = yield* random.uuidV4();
    yield* gh(
      [
        "workflow",
        "run",
        CLOUD_WORKFLOW,
        "--ref",
        "main",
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
    // The run is found by the unique request id in its display title,
    // never by head sha (several runs can share a commit).
    let found: { readonly databaseId: number; readonly url: string } | undefined;
    for (let attempt = 0; attempt < 20 && found === undefined; attempt++) {
      const listed = yield* gh(
        [
          "run",
          "list",
          "--workflow",
          CLOUD_WORKFLOW,
          "--limit",
          "10",
          "--json",
          "databaseId,displayTitle,url,status",
        ],
        input.repoDir,
      );
      const runs = yield* decodeRunsJson(listed).pipe(
        Effect.mapError(() => fail("could not read the run list from gh")),
      );
      found = runs.find((candidate) => candidate.displayTitle.includes(requestId));
      if (found === undefined) yield* Effect.sleep("3 seconds");
    }
    if (found === undefined) {
      return yield* fail(`no cloud run for request ${requestId} appeared`);
    }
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
    const polled = yield* Effect.gen(function* () {
      let current = yield* view(cwd);
      while (current.status !== "completed") {
        yield* Effect.sleep("10 seconds");
        current = yield* view(cwd);
      }
      return current;
    }).pipe(Effect.timeout(options.timeoutMs), Effect.option);
    if (Option.isNone(polled)) {
      yield* fs.remove(workDir, { recursive: true, force: true }).pipe(Effect.ignore);
      return {
        conclusion: "timed_out" as const,
        url: "",
        summary: `Cloud run ${runId} did not finish within ${Math.round(options.timeoutMs / 60_000)} minutes.`,
        verified: false,
      };
    }
    const current = polled.value;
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
      const verified = result !== null && digestHex !== "" && result.payloadSha256 === digestHex;
      const tail = new TextDecoder().decode(logs).trim().split("\n").slice(-20).join("\n");
      return {
        conclusion,
        url: current.url,
        summary: verified
          ? `Cloud ${result!.profile} at ${result!.commit.slice(0, 12)}: ${conclusion} (GitHub's run conclusion; artifact digest checked as a download check only).\n${tail}`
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
      yield* gh(["run", "cancel", String(runId)], repoDir).pipe(Effect.asVoid);
    },
  );

  return CloudBuildService.of({ dispatch, cancel, awaitResult });
});

export const layer = Layer.effect(CloudBuildService, make);
