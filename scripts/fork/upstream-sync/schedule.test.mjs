import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";
import { readHistory, scheduledAttempt } from "./schedule.mjs";

NodeTest.test("scheduled history uses the job token even when anonymous reads fail", async () => {
  const read = async (url, options) => {
    NodeAssert.equal(url, "https://api.github.com/repos/Flame119052/tess/actions/runs/13/jobs");
    NodeAssert.equal(options.redirect, "error");
    if (!options.headers?.authorization) return new Response(null, { status: 403 });
    NodeAssert.equal(options.headers.authorization, "Bearer fixture");
    return Response.json({ jobs: [] });
  };
  NodeAssert.deepEqual(await readHistory("/runs/13/jobs", read, "fixture"), { jobs: [] });
});

NodeTest.test("public history remains available to a job without Actions read access", async () => {
  const headers = [];
  const read = async (_, options) => {
    headers.push(options.headers?.authorization);
    return headers.length === 1 ? new Response(null, { status: 403 }) : Response.json({ jobs: [] });
  };
  NodeAssert.deepEqual(await readHistory("/runs/13/jobs", read, "fixture"), { jobs: [] });
  NodeAssert.deepEqual(headers, ["Bearer fixture", undefined]);
  await NodeAssert.rejects(
    readHistory("/runs/13/jobs", async () => new Response("private", { status: 403 }), "fixture"),
    { message: "Sync history returned HTTP 403." },
  );
});

function run(id, time, conclusion = "success") {
  return { id, run_number: id, created_at: `2026-12-${time}:00Z`, status: "completed", conclusion };
}

const primary = run(12, "12T04:17");
const recovery = run(13, "12T16:43");
const decision = (runs, jobs = []) =>
  scheduledAttempt("13", async (path) =>
    path.startsWith("/workflows/") ? { workflow_runs: runs } : { jobs, total_count: jobs.length },
  );

NodeTest.test("a missing primary and an earlier day's success still run a catch-up", async () => {
  NodeAssert.equal((await decision([recovery, run(5, "11T16:43")])).skip, false);
  NodeAssert.equal((await decision([recovery])).skip, false);
});

NodeTest.test("an earlier success suppresses the fallback even across UTC midnight", async () => {
  NodeAssert.equal((await decision([recovery, primary])).skip, true);
  NodeAssert.equal((await decision([run(13, "13T02:30"), primary])).skip, true);
  NodeAssert.equal((await decision([run(13, "13T04:17"), primary])).skip, false);
});

NodeTest.test(
  "a delayed primary cannot duplicate a recovery and a later run cannot suppress the first",
  async () => {
    NodeAssert.equal((await decision([run(13, "12T19:00"), run(12, "12T16:43")])).skip, true);
    NodeAssert.equal((await decision([run(14, "12T19:00"), recovery])).skip, false);
    NodeAssert.equal(
      (await decision([recovery, { ...primary, status: "in_progress", conclusion: null }])).skip,
      true,
    );
  },
);

NodeTest.test(
  "recover a failed checkout but never retry an attempted model call automatically",
  async () => {
    for (const conclusion of ["failure", "cancelled", "timed_out"]) {
      const runs = [recovery, { ...primary, conclusion }];
      const jobs = (outcome) => [{ steps: [{ name: "Resolve conflicts", conclusion: outcome }] }];
      NodeAssert.equal((await decision(runs, jobs("skipped"))).skip, false);
      const blocked = await decision(runs, jobs(conclusion));
      NodeAssert.equal(blocked.skip, true);
      NodeAssert.equal(blocked.blocked, true);
      NodeAssert.equal((await decision(runs, jobs("success"))).skip, true);
    }
  },
);

NodeTest.test("history errors, missing timestamps, and partial job lists fail closed", async () => {
  await NodeAssert.rejects(decision([]), /missing/);
  await NodeAssert.rejects(decision([{ ...recovery, created_at: "bad" }]), /timestamp/);
  await NodeAssert.rejects(
    decision([recovery, { ...primary, conclusion: "failure" }], [{}]),
    /Incomplete/,
  );
  await NodeAssert.rejects(
    scheduledAttempt("13", () => {
      throw new Error("unavailable");
    }),
    /unavailable/,
  );
});
