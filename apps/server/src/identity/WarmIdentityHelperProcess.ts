// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-date -- the persistent native helper needs cancellable stdio ownership, idle reaping, and process lifetime outside Effect's one-shot runner.
import * as NodeChildProcess from "node:child_process";

export type WarmHelperCommand = "status" | "enroll" | "verify" | "reset" | "cancel";

interface PendingRequest {
  readonly resolve: (value: Record<string, unknown>) => void;
  readonly reject: (error: Error) => void;
  readonly timer: NodeJS.Timeout;
}

const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60_000;

/**
 * One long-lived `t3-identity serve` process. The face model stays compiled between checks;
 * the helper opens the camera only inside an enroll/verify request, so the LED is off while it idles.
 */
export class WarmIdentityHelperProcess {
  private readonly child: NodeChildProcess.ChildProcessWithoutNullStreams;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly idleTimer: NodeJS.Timeout;
  private stdoutBuffer = "";
  private nextRequestId = 0;
  private stopped = false;
  private lastUsedAt = Date.now();

  constructor(helperPath: string, idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS) {
    this.child = NodeChildProcess.spawn(helperPath, ["serve"], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", this.onStdout);
    this.child.stderr.resume();
    this.child.stdin.on("error", (cause) => this.failAll(cause));
    this.child.on("error", (cause) => this.failAll(cause));
    this.child.on("exit", (code, signal) => {
      this.failAll(new Error(`Identity helper exited (${signal ?? code ?? "unknown"}).`));
    });
    this.idleTimer = setInterval(
      () => {
        if (this.pending.size === 0 && Date.now() - this.lastUsedAt >= idleTimeoutMs) this.stop();
      },
      Math.min(10_000, idleTimeoutMs),
    );
    this.idleTimer.unref();
    this.child.unref();
  }

  get exited() {
    return this.stopped || this.child.exitCode !== null || this.child.signalCode !== null;
  }

  private readonly onStdout = (chunk: string) => {
    this.stdoutBuffer += chunk;
    for (;;) {
      const newline = this.stdoutBuffer.indexOf("\n");
      if (newline < 0) return;
      const line = this.stdoutBuffer.slice(0, newline).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      if (!line) continue;
      let value: Record<string, unknown>;
      try {
        value = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      const pending = typeof value.id === "string" ? this.pending.get(value.id) : undefined;
      if (pending === undefined) continue;
      this.pending.delete(value.id as string);
      clearTimeout(pending.timer);
      this.lastUsedAt = Date.now();
      pending.resolve(value);
    }
  };

  private failAll(error: Error) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  request(
    command: WarmHelperCommand,
    input: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<Record<string, unknown>> {
    if (this.exited) return Promise.reject(new Error("Identity helper is not running."));
    const id = `identity-${++this.nextRequestId}`;
    this.lastUsedAt = Date.now();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Identity helper ${command} timed out.`));
        this.stop();
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(`${JSON.stringify({ ...input, command, id })}\n`, (cause) => {
        if (!cause || !this.pending.delete(id)) return;
        clearTimeout(timer);
        reject(cause);
      });
    });
  }

  /** Ends the in-flight camera request and waits for the camera to close; the warm model survives. */
  async cancelActive(timeoutMs = 2_000): Promise<void> {
    try {
      await this.request("cancel", {}, timeoutMs);
    } catch {
      this.stop();
    }
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    clearInterval(this.idleTimer);
    this.failAll(new Error("Identity helper stopped."));
    try {
      this.child.kill("SIGTERM");
    } catch {}
  }
}
