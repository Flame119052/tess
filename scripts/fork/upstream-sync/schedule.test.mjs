import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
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

const current = run(13, "12T04:17");
const decision = (runs) => scheduledAttempt("13", async () => ({ workflow_runs: runs }));

NodeTest.test("the only automatic sync is at 09:47 in India", () => {
  const workflow = NodeFS.readFileSync(
    new URL("../../../.github/workflows/upstream-sync.yml", import.meta.url),
    "utf8",
  );
  NodeAssert.deepEqual(
    [...workflow.matchAll(/^\s*- cron: "([^"]+)"/gm)].map((entry) => entry[1]),
    ["17 4 * * *"],
  );
});

NodeTest.test(
  "an earlier scheduled attempt uses the day even after failure or cancellation",
  async () => {
    for (const conclusion of ["success", "failure", "cancelled", "timed_out", null]) {
      const earlier = {
        ...run(12, "12T03:00", conclusion),
        status: conclusion ? "completed" : "in_progress",
      };
      NodeAssert.equal((await decision([current, earlier])).skip, true);
    }
  },
);

NodeTest.test("India midnight separates days even for a delayed run", async () => {
  NodeAssert.equal((await decision([current, run(12, "11T18:30")])).skip, true);
  NodeAssert.equal((await decision([current, run(12, "11T18:29")])).skip, false);
});

NodeTest.test(
  "a missed day, skipped job or later run cannot suppress the first attempt",
  async () => {
    NodeAssert.equal((await decision([current])).skip, false);
    NodeAssert.equal((await decision([current, run(12, "10T04:17")])).skip, false);
    NodeAssert.equal((await decision([current, run(12, "12T02:00", "skipped")])).skip, false);
    NodeAssert.equal((await decision([run(14, "12T04:20"), current])).skip, false);
  },
);

NodeTest.test("missing history and invalid timestamps fail closed", async () => {
  await NodeAssert.rejects(decision([]), /missing/);
  await NodeAssert.rejects(decision([{ ...current, created_at: "bad" }]), /timestamp/);
  await NodeAssert.rejects(
    scheduledAttempt("13", () => {
      throw new Error("unavailable");
    }),
    /unavailable/,
  );
});
