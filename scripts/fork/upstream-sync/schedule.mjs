import * as NodeFS from "node:fs";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeURL from "node:url";

const actions = "https://api.github.com/repos/Flame119052/tess/actions";
const history = "/workflows/upstream-sync.yml/runs?branch=main&event=schedule&per_page=100";

export async function readHistory(path, request = fetch, token = process.env.GH_TOKEN) {
  const get = (auth) =>
    request(actions + path, {
      headers: auth ? { authorization: `Bearer ${auth}` } : {},
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
  let response = await get(token);
  // This history is public even when the read-only prepare job lacks Actions access.
  if (token && (response.status === 401 || response.status === 403)) {
    await response.body?.cancel();
    response = await get();
  }
  if (!response.ok) throw new Error(`Sync history returned HTTP ${response.status}.`);
  return response.json();
}

function windowStart(created) {
  const time = Date.parse(created);
  if (!Number.isFinite(time)) throw new Error("Invalid sync run timestamp.");
  // Group delayed runs across midnight with the previous 04:00 UTC window.
  return Math.floor((time - 4 * 3_600_000) / 86_400_000);
}

export async function scheduledAttempt(runId, get = readHistory) {
  const { workflow_runs: runs } = await get(history);
  const current = runs.find((run) => String(run.id) === runId);
  if (!current || current.run_number == null)
    throw new Error("Scheduled run missing from history.");
  const window = windowStart(current.created_at);
  for (const run of runs) {
    if (run.run_number >= current.run_number || windowStart(run.created_at) !== window) continue;
    if (run.conclusion === "skipped") continue;
    if (run.conclusion === "success")
      return { skip: true, reason: `Run ${run.id} already succeeded.` };
    if (run.status !== "completed") return { skip: true, reason: `Run ${run.id} is still active.` };
    // A failed or cancelled run may already have spent its inference budget.
    const { jobs, total_count: total } = await get(`/runs/${run.id}/jobs?filter=all&per_page=100`);
    if (jobs.length !== total || jobs.some((job) => !Array.isArray(job.steps))) {
      throw new Error(`Incomplete job history for run ${run.id}.`);
    }
    if (
      jobs.some((job) =>
        job.steps.some(
          (step) => step.name === "Resolve conflicts" && step.conclusion !== "skipped",
        ),
      )
    ) {
      return {
        skip: true,
        blocked: true,
        reason: `Run ${run.id} reached conflict resolution. Inspect it before a manual retry.`,
      };
    }
  }
  return {
    skip: false,
    reason:
      "No earlier success or conflict resolution in this window. Checking all pending upstream changes.",
  };
}

if (process.argv[1] && import.meta.url === NodeURL.pathToFileURL(process.argv[1]).href) {
  if (process.env.GITHUB_RUN_ATTEMPT !== "1") {
    throw new Error(
      "Use a fresh manual dispatch for recovery. A rerun reuses the old base and can repeat inference.",
    );
  }
  for (let attempt = 1; ; attempt++) {
    try {
      const decision = await scheduledAttempt(process.env.GITHUB_RUN_ID);
      NodeFS.appendFileSync(process.env.GITHUB_OUTPUT, `skip=${decision.skip}\n`);
      NodeFS.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${decision.reason}\n`);
      if (decision.blocked) {
        NodeFS.appendFileSync(process.env.GITHUB_OUTPUT, "blocked=true\n");
        process.exitCode = 1;
      }
      break;
    } catch (error) {
      if (attempt === 3) throw error;
      await NodeTimersPromises.setTimeout(attempt * 2000);
    }
  }
}
