import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeTest from "node:test";
import * as NodeURL from "node:url";

const wrapper = NodeURL.fileURLToPath(new URL("./run-with-deadline.mjs", import.meta.url));

NodeTest.test("returns the command's exit code before the deadline", () => {
  const run = NodeChildProcess.spawnSync(process.execPath, [
    wrapper,
    "2",
    process.execPath,
    "-e",
    "process.exit(7)",
  ]);
  NodeAssert.equal(run.status, 7);
});

NodeTest.test(
  "a deadline terminates the process group, including a child that ignores SIGTERM",
  (t) => {
    const leader = `
    const { spawn } = require("node:child_process");
    const child = spawn(process.execPath, ["-e",
      "process.on('SIGTERM', () => {}); console.log(process.pid); setInterval(() => {}, 1000);"
    ], { stdio: "inherit" });
    child.on("exit", () => process.exit(1));
  `;
    const run = NodeChildProcess.spawnSync(
      process.execPath,
      [wrapper, "1", process.execPath, "-e", leader],
      {
        encoding: "utf8",
        timeout: 5000,
      },
    );
    const pid = Number(run.stdout.trim());
    NodeAssert.ok(Number.isInteger(pid) && pid > 1, run.stderr);
    const status = NodeChildProcess.spawnSync("ps", ["-p", String(pid), "-o", "stat="], {
      encoding: "utf8",
    });
    if (status.status === 0 && !status.stdout.trim().startsWith("Z")) {
      t.after(() => process.kill(pid, "SIGKILL"));
      NodeAssert.fail(`The fixture child survived the timeout: ${status.stdout.trim()}`);
    }
    NodeAssert.equal(run.status, 124, run.stderr);
  },
);
