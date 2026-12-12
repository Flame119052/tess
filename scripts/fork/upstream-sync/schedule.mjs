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

const indiaDate = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" });

function syncDay(created) {
  const time = Date.parse(created);
  if (!Number.isFinite(time)) throw new Error("Invalid sync run timestamp.");
  return indiaDate.format(time);
}

export async function scheduledAttempt(runId, get = readHistory) {
  const { workflow_runs: runs } = await get(history);
  const current = runs.find((run) => String(run.id) === runId);
  if (!current || current.run_number == null)
    throw new Error("Scheduled run missing from history.");
  const today = syncDay(current.created_at);
  const earlier = runs.find(
    (run) =>
      run.run_number < current.run_number &&
      run.conclusion !== "skipped" &&
      syncDay(run.created_at) === today,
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
