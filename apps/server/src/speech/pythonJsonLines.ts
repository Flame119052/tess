// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- This is the promise-based native process boundary wrapped by Effect services.
import * as NodeChildProcess from "node:child_process";

interface PendingResponse {
  readonly resolve: (value: Record<string, unknown>) => void;
  readonly reject: (error: Error) => void;
  readonly timer: NodeJS.Timeout;
}

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

export class PythonJsonLinesProcess {
  private readonly child: NodeChildProcess.ChildProcess;
  private readonly pending: PendingResponse[] = [];
  private stdoutBuffer = "";
  private stderrTail = "";
  private requestTail: Promise<unknown> = Promise.resolve();
  private startupResolve!: (value: Record<string, unknown>) => void;
  private startupReject!: (error: Error) => void;
  private startupSettled = false;
  private readonly startupTimer: NodeJS.Timeout;
  readonly startup: Promise<Record<string, unknown>>;

  private constructor(
    command: string,
    args: readonly string[],
    cwd: string,
    startupTimeoutMs: number,
  ) {
    this.child = NodeChildProcess.spawn(command, [...args], {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.startup = new Promise((resolve, reject) => {
      this.startupResolve = resolve;
      this.startupReject = reject;
    });
    this.startupTimer = setTimeout(() => {
      this.failStartup(new Error(`Python sidecar startup timed out after ${startupTimeoutMs}ms.`));
      this.child.kill("SIGTERM");
    }, startupTimeoutMs);
    this.startupTimer.unref();
    this.child.stdout!.setEncoding("utf8");
    this.child.stderr!.setEncoding("utf8");
    this.child.stdout!.on("data", (chunk: string) => this.acceptStdout(chunk));
    this.child.stderr!.on("data", (chunk: string) => {
      this.stderrTail = `${this.stderrTail}${chunk}`.slice(-2_000);
    });
    this.child.once("error", (error) => this.failAll(error));
    this.child.once("exit", (code, signal) => {
      if (!this.startupSettled) {
        this.failStartup(
          new Error(
            `Python sidecar exited before startup (${code ?? signal ?? "unknown"})${this.stderrTail ? `: ${this.stderrTail.trim()}` : ""}`,
          ),
        );
      }
      this.failAll(new Error(`Python sidecar exited (${code ?? signal ?? "unknown"}).`));
    });
  }

  static start(command: string, args: readonly string[], cwd: string, startupTimeoutMs = 120_000) {
    return new PythonJsonLinesProcess(command, args, cwd, startupTimeoutMs);
  }

  request(payload: Record<string, unknown>, timeoutMs = 5_000): Promise<Record<string, unknown>> {
    const run = this.requestTail.then(() => this.requestNow(payload, timeoutMs));
    this.requestTail = run.catch(() => undefined);
    return run;
  }

  close() {
    this.child.kill("SIGTERM");
  }

  private requestNow(payload: Record<string, unknown>, timeoutMs: number) {
    if (this.child.exitCode !== null || this.child.killed) {
      return Promise.reject(new Error("Python sidecar is not running."));
    }
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.pending.findIndex((entry) => entry.timer === timer);
        if (index >= 0) this.pending.splice(index, 1);
        reject(new Error(`Python sidecar response timed out after ${timeoutMs}ms.`));
      }, timeoutMs);
      this.pending.push({ resolve, reject, timer });
      this.child.stdin!.write(`${JSON.stringify(payload)}\n`, (error) => {
        if (!error) return;
        clearTimeout(timer);
        const index = this.pending.findIndex((entry) => entry.timer === timer);
        if (index >= 0) this.pending.splice(index, 1);
        reject(error);
      });
    });
  }

  private acceptStdout(chunk: string) {
    this.stdoutBuffer += chunk;
    while (true) {
      const newline = this.stdoutBuffer.indexOf("\n");
      if (newline < 0) return;
      const line = this.stdoutBuffer.slice(0, newline).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      if (line.length > 0) this.acceptLine(line);
    }
  }

  private acceptLine(line: string) {
    let decoded: unknown;
    try {
      decoded = JSON.parse(line);
    } catch {
      this.failAll(new Error("Python sidecar emitted invalid JSON."));
      return;
    }
    const record = asRecord(decoded);
    if (!record) {
      this.failAll(new Error("Python sidecar emitted a non-object response."));
      return;
    }
    if (!this.startupSettled) {
      this.startupSettled = true;
      clearTimeout(this.startupTimer);
      if (record.ok === true) this.startupResolve(record);
      else
        this.startupReject(
          new Error(
            typeof record.error === "string" ? record.error : "Python sidecar startup failed.",
          ),
        );
      return;
    }
    const next = this.pending.shift();
    if (!next) return;
    clearTimeout(next.timer);
    if (record.ok === true) next.resolve(record);
    else
      next.reject(
        new Error(
          typeof record.error === "string" ? record.error : "Python sidecar request failed.",
        ),
      );
  }

  private failStartup(error: Error) {
    if (this.startupSettled) return;
    this.startupSettled = true;
    clearTimeout(this.startupTimer);
    this.startupReject(error);
  }

  private failAll(error: Error) {
    this.failStartup(error);
    while (this.pending.length > 0) {
      const next = this.pending.shift()!;
      clearTimeout(next.timer);
      next.reject(error);
    }
  }
}
