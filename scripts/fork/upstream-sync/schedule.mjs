import * as NodeFS from "node:fs";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeURL from "node:url";

const actions = "https://api.github.com/repos/Flame119052/tess/actions";
const history = "/workflows/upstream-sync.yml/runs?branch=main&per_page=100";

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

const indiaDate = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" });

export async function scheduledAttempt(runId, get = readHistory, now = Date.now()) {
  const start = `${indiaDate.format(now)}T04:17:00Z`;
  const due = Date.parse(start);
  if (now < due) return { skip: true, reason: "Today's 09:47 India sync is not due yet." };

  const { workflow_runs, total_count } = await get(`${history}&created=%3E%3D${start}`);
  if (workflow_runs.length !== total_count) throw new Error("Sync history is incomplete.");
  // The runs API omits dispatch inputs. Only the clock dispatch gets this run title.
  const runs = workflow_runs.filter((run) => {
    if (
      run.event !== "schedule" &&
      !(run.event === "workflow_dispatch" && run.display_title === "Daily Upstream Sync (iMac)")
    )
      return false;
    const created = Date.parse(run.created_at);
    if (!Number.isFinite(created)) throw new Error("Invalid sync run timestamp.");
    if (!Number.isSafeInteger(run.run_number)) throw new Error("Invalid sync run number.");
    return created >= due;
  });
  const current = runs.find((run) => String(run.id) === runId);
  if (!current) {
    // Checkout can cross 09:47 after an older event was queued. A stale event must leave today's slot free.
    const queued = await get(`/runs/${runId}`);
    if (String(queued.id) === runId && Date.parse(queued.created_at) < due)
      return { skip: true, reason: "This run was queued before today's 09:47 India sync." };
    throw new Error("Scheduled run missing from history.");
  }
  const earlier = runs.find(
    (run) => run.run_number < current.run_number && run.conclusion !== "skipped",
  );
  return earlier
    ? { skip: true, reason: `Run ${earlier.id} already used today's scheduled attempt.` }
    : { skip: false, reason: "Checking all pending upstream changes." };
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
      break;
    } catch (error) {
      if (attempt === 3) throw error;
      await NodeTimersPromises.setTimeout(attempt * 2000);
    }
  }
}
