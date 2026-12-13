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
  return { id, run_number: id, event: "schedule", created_at: `2026-12-${time}:00Z`, conclusion };
}

const current = run(13, "12T04:20", null);
const mac = (run) => ({
  ...run,
  event: "workflow_dispatch",
  display_title: "Daily Upstream Sync (iMac)",
});
const decision = (runs, now = current.created_at, count = runs.length) =>
  scheduledAttempt(
    "13",
    async () => ({ workflow_runs: runs, total_count: count }),
    Date.parse(now),
  );

NodeTest.test("the 09:47 India schedule and the Mac use the same daily check", () => {
  const workflow = NodeFS.readFileSync(
    new URL("../../../.github/workflows/upstream-sync.yml", import.meta.url),
    "utf8",
  );
  NodeAssert.deepEqual(
    [...workflow.matchAll(/^\s*- cron: "([^"]+)"/gm)].map((entry) => entry[1]),
    ["17 4 * * *"],
  );
  // A preview may be running when both clocks arrive. Neither pending request may evict the other.
  NodeAssert.match(
    workflow,
    /concurrency:\n  group: upstream-sync\n  queue: max\n  cancel-in-progress: false/,
  );
  NodeAssert.match(workflow, /inputs.daily && 'Daily Upstream Sync \(iMac\)'/);
  NodeAssert.match(
    workflow,
    /if: github.event_name == 'schedule' \|\| \(inputs.daily && !inputs.dry_run\)/,
  );
});

NodeTest.test("the first clock wins in either order and manual runs stay independent", async () => {
  const first = run(12, "12T04:17");
  NodeAssert.equal((await decision([current, mac(first)])).skip, true);
  NodeAssert.equal((await decision([mac(current), first])).skip, true);
  NodeAssert.equal((await decision([mac(current), mac(first)])).skip, true);
  NodeAssert.equal((await decision([mac(current)])).skip, false);
  for (const title of ["Preview upstream sync", "Manual upstream sync"]) {
    NodeAssert.equal(
      (await decision([current, { ...mac(first), display_title: title }])).skip,
      false,
    );
  }
  await scheduledAttempt(
    "13",
    async (path) => {
      const query = new URL(path, "https://api.github.com").searchParams;
      NodeAssert.equal(query.has("event"), false);
      NodeAssert.equal(query.get("branch"), "main");
      NodeAssert.equal(query.get("created"), ">=2026-12-12T04:17:00Z");
      return { workflow_runs: [current], total_count: 1 };
    },
    Date.parse(current.created_at),
  );
});

NodeTest.test(
  "an earlier scheduled attempt uses the day even after failure or cancellation",
  async () => {
    for (const conclusion of ["success", "failure", "cancelled", "timed_out", null]) {
      const earlier = {
        ...run(12, "12T04:17", conclusion),
        status: conclusion ? "completed" : "in_progress",
      };
      NodeAssert.equal((await decision([current, earlier])).skip, true);
    }
  },
);

NodeTest.test("late events before 09:47 cannot start work or consume the new day", async () => {
  for (const time of ["11T18:30", "12T04:16"]) {
    const late = run(13, time);
    NodeAssert.equal((await decision([late], late.created_at)).skip, true);
    NodeAssert.equal((await decision([current, run(12, time)])).skip, false);
  }
  const onTime = run(13, "12T04:17");
  NodeAssert.equal((await decision([onTime], onTime.created_at)).skip, false);
  NodeAssert.equal((await decision([current], "2026-12-12T18:29:59Z")).skip, false);
  const queuedBefore = await scheduledAttempt(
    "12",
    async (path) =>
      path === "/runs/12" ? run(12, "12T04:16") : { workflow_runs: [current], total_count: 1 },
    Date.parse(current.created_at),
  );
  NodeAssert.equal(queuedBefore.skip, true);
});

NodeTest.test(
  "a missed day, skipped job or later run cannot suppress the first attempt",
  async () => {
    NodeAssert.equal((await decision([current])).skip, false);
    NodeAssert.equal((await decision([current, run(12, "10T04:17")])).skip, false);
    NodeAssert.equal((await decision([current, run(12, "12T04:17", "skipped")])).skip, false);
    NodeAssert.equal((await decision([run(14, "12T04:20"), current])).skip, false);
  },
);

NodeTest.test("missing history and invalid timestamps fail closed", async () => {
  await NodeAssert.rejects(decision([]), /missing/);
  await NodeAssert.rejects(decision([current], current.created_at, 101), /incomplete/);
  await NodeAssert.rejects(decision([{ ...mac(current), display_title: "unexpected" }]), /missing/);
  await NodeAssert.rejects(decision([{ ...current, created_at: "bad" }]), /timestamp/);
  await NodeAssert.rejects(
    scheduledAttempt(
      "13",
      () => {
        throw new Error("unavailable");
      },
      Date.parse(current.created_at),
    ),
    /unavailable/,
  );
});
