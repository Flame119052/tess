// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalTimers:off globalDate:off
// Launches a packaged desktop app against a seeded T3 home, opens a thread, and checks its
// messages render. Release jobs run it so a build whose backend or bundle cannot start fails
// before it is published.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeUtil from "node:util";
import { chromium, type Browser, type Page } from "playwright-core";

// A snapshot from an older build on purpose: the packaged server must migrate it forward, as it
// does for every upgrading user. It holds one project and two threads, nothing else.
const FIXTURE_DB = NodePath.join(import.meta.dirname, "fixtures/desktop-launch/statev2.sqlite");
const THREAD_TITLE = "Release launch check";
const THREAD_MESSAGE = "The release opens and shows this thread.";
// Small CI Macs can take minutes to open the first window.
const STEP_TIMEOUT_MS = Number(process.env.T3CODE_SMOKE_STEP_TIMEOUT_MS) || 60_000;

const { values } = NodeUtil.parseArgs({
  options: {
    executable: { type: "string" },
    // An unpackaged app directory for a plain Electron executable, as PR CI runs it.
    app: { type: "string" },
    "artifacts-dir": { type: "string" },
  },
});
const executable = values.executable;
if (!executable)
  throw new Error(
    "Usage: smoke-desktop-app.ts --executable <app> [--app <dir>] [--artifacts-dir <dir>]",
  );
const artifactsDir = NodePath.resolve(values["artifacts-dir"] ?? "desktop-launch-check");

const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-desktop-launch-"));
const t3Home = NodePath.join(home, "t3");
NodeFS.mkdirSync(NodePath.join(t3Home, "userdata"), { recursive: true });
NodeFS.copyFileSync(FIXTURE_DB, NodePath.join(t3Home, "userdata/statev2.sqlite"));

let step = "launching the app";
let child: NodeChildProcess.ChildProcess | undefined;
let browser: Browser | undefined;

// Leaves evidence for a launch that hangs: what is on screen, which processes run, and the T3 logs.
const captureEvidence = (label: string) => {
  NodeFS.mkdirSync(artifactsDir, { recursive: true });
  const run = (command: string, args: Array<string>, file: string) => {
    const result = NodeChildProcess.spawnSync(command, args, { encoding: "utf8", timeout: 20_000 });
    NodeFS.writeFileSync(
      NodePath.join(artifactsDir, file),
      `${result.stdout ?? ""}${result.stderr ?? ""}`,
    );
  };
  // eslint-disable-next-line t3code/no-global-process-runtime -- Standalone release script has no Effect runtime.
  if (NodeOS.platform() === "darwin") {
    run(
      "screencapture",
      ["-x", NodePath.join(artifactsDir, `screen-${label}.png`)],
      `screencapture-${label}.txt`,
    );
  }
  run("ps", ["-Ao", "pid,ppid,etime,pcpu,command"], `processes-${label}.txt`);
  const logs = NodePath.join(t3Home, "userdata/logs");
  if (NodeFS.existsSync(logs))
    NodeFS.cpSync(logs, NodePath.join(artifactsDir, `logs-${label}`), { recursive: true });
  console.error(`Saved launch evidence (${label}) while ${step}.`);
};
const evidenceTimer = setTimeout(() => captureEvidence("60s"), 60_000);
evidenceTimer.unref();
// Playwright can reject outside the awaited call; record where it was instead of dying silently.
process.on("unhandledRejection", (error) => {
  console.error(`Desktop launch check failed while ${step} (unhandled).`);
  console.error(error instanceof Error ? error.message : error);
  captureEvidence("failure");
  process.exit(1);
});
// Packaged apps ignore Node inspector flags (cca1e3e1e), so Playwright's Electron launcher, which
// waits on --inspect, never connects. Chromium's DevTools port still opens; attach through that.
const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = NodeNet.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() =>
        address && typeof address === "object"
          ? resolve(address.port)
          : reject(new Error("no port")),
      );
    });
  });
const deadline = (ms: number) => Date.now() + ms;

try {
  const port = await freePort();
  child = NodeChildProcess.spawn(
    executable,
    [
      ...(values.app ? [NodePath.resolve(values.app)] : []),
      // Linux CI runners do not allow the Chromium sandbox's user namespaces.
      "--no-sandbox",
      `--remote-debugging-port=${port}`,
    ],
    {
      // HOME stays real: on macOS a fake HOME has no login keychain, and safeStorage blocks the
      // main process on a keychain dialog. macOS keeps its Electron profile in the runner's HOME.
      env: {
        ...process.env,
        XDG_CONFIG_HOME: NodePath.join(home, ".config"),
        XDG_DATA_HOME: NodePath.join(home, ".local/share"),
        T3CODE_HOME: t3Home,
        T3CODE_TELEMETRY_ENABLED: "false",
        T3CODE_DISABLE_AUTO_UPDATE: "true",
      },
      stdio: ["ignore", "inherit", "inherit"],
    },
  );
  const launchBy = deadline(STEP_TIMEOUT_MS);
  while (!browser) {
    if (child.exitCode !== null) throw new Error(`the app exited with code ${child.exitCode}`);
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`).catch(() => undefined);
    if (!browser) {
      if (Date.now() > launchBy) throw new Error(`no DevTools endpoint on port ${port}`);
      await NodeTimersPromises.setTimeout(1000);
    }
  }
  step = "waiting for the first window";
  const windowBy = deadline(STEP_TIMEOUT_MS);
  let page: Page | undefined;
  while (!page) {
    page = browser
      .contexts()
      .flatMap((context) => context.pages())
      .find((candidate) => !candidate.url().startsWith("devtools://"));
    if (!page) {
      if (Date.now() > windowBy) throw new Error("no app window appeared");
      await NodeTimersPromises.setTimeout(1000);
    }
  }
  // A backend that never starts leaves no window, or only the "could not start" window, so the
  // thread wait below fails either way and its screenshot shows the startup error.
  try {
    step = `finding "${THREAD_TITLE}" in the sidebar`;
    const thread = page.locator("li[data-thread-item]", { hasText: THREAD_TITLE });
    await thread.waitFor({ timeout: STEP_TIMEOUT_MS });
    step = "opening the thread";
    await thread.click();
    await page.getByText(THREAD_MESSAGE).waitFor({ timeout: STEP_TIMEOUT_MS });
  } catch (error) {
    NodeFS.mkdirSync(artifactsDir, { recursive: true });
    await page
      .screenshot({ path: NodePath.join(artifactsDir, "window.png"), timeout: 10_000 })
      .catch(() => {});
    throw error;
  }
  console.log("Desktop launch check passed: the app opened and showed the seeded thread.");
} catch (error) {
  console.error(`Desktop launch check failed while ${step}.`);
  captureEvidence("failure");
  console.error(error instanceof Error ? error.message : error);
  const logs = NodePath.join(t3Home, "userdata/logs");
  if (NodeFS.existsSync(logs)) {
    NodeFS.cpSync(logs, NodePath.join(artifactsDir, "logs"), { recursive: true });
    const serverLog = NodePath.join(logs, "server-child.log");
    if (NodeFS.existsSync(serverLog)) {
      console.error("\nLast backend output (server-child.log):");
      console.error(NodeFS.readFileSync(serverLog, "utf8").split("\n").slice(-20).join("\n"));
    }
  }
  process.exitCode = 1;
} finally {
  await browser?.close().catch(() => {});
  if (child && child.exitCode === null) {
    child.kill("SIGTERM");
    await NodeTimersPromises.setTimeout(5000);
    // A hung app never finishes closing; kill it so the job does not wait for its timeout.
    if (child.exitCode === null) child.kill("SIGKILL");
  }
  NodeFS.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
}
