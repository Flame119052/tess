import * as NodeChildProcess from "node:child_process";

const [seconds, command, ...args] = process.argv.slice(2);
const delay = Number(seconds) * 1000;
if (!Number.isSafeInteger(delay) || delay < 1 || delay > 2_147_483_647 || !command) {
  throw new Error("Expected a valid timeout in seconds and a command.");
}

const child = NodeChildProcess.spawn(command, args, { detached: true, stdio: "inherit" });

function killGroup() {
  if (!child.pid) return;
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
}

let forcedExit;
function stop(status) {
  forcedExit ??= status;
  killGroup();
}

const timer = setTimeout(() => stop(124), delay);
process.once("SIGINT", () => stop(130));
process.once("SIGTERM", () => stop(143));
child.once("error", (error) => {
  clearTimeout(timer);
  console.error(error.message);
  process.exitCode = 1;
});
child.once("exit", (status) => {
  clearTimeout(timer);
  killGroup();
  process.exitCode = forcedExit ?? status ?? 1;
});
