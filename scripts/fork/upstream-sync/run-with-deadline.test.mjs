import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const wrapper = fileURLToPath(new URL("./run-with-deadline.mjs", import.meta.url));

test("returns the command's exit code before the deadline", () => {
  const run = spawnSync(process.execPath, [wrapper, "2", process.execPath, "-e", "process.exit(7)"]);
  assert.equal(run.status, 7);
});

test("a deadline terminates the process group, including a child that ignores SIGTERM", (t) => {
  const leader = `
    const { spawn } = require("node:child_process");
    const child = spawn(process.execPath, ["-e",
      "process.on('SIGTERM', () => {}); console.log(process.pid); setInterval(() => {}, 1000);"
    ], { stdio: "inherit" });
    child.on("exit", () => process.exit(1));
  `;
  const run = spawnSync(process.execPath, [wrapper, "1", process.execPath, "-e", leader], {
    encoding: "utf8",
    timeout: 5000,
  });
  const pid = Number(run.stdout.trim());
  assert.ok(Number.isInteger(pid) && pid > 1, run.stderr);
  const status = spawnSync("ps", ["-p", String(pid), "-o", "stat="], { encoding: "utf8" });
  if (status.status === 0 && !status.stdout.trim().startsWith("Z")) {
    t.after(() => process.kill(pid, "SIGKILL"));
    assert.fail(`The fixture child survived the timeout: ${status.stdout.trim()}`);
  }
  assert.equal(run.status, 124, run.stderr);
});
