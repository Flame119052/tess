// @effect-diagnostics nodeBuiltinImport:off globalConsole:off -- Linux shutdown inhibition owns exactly the child process it spawned.
import * as NodeChildProcess from "node:child_process";

/**
 * Linux's real user-space mechanism is a logind delay inhibitor. `systemd-inhibit` holds that
 * inhibitor only while the child it launches remains alive, so the handle is deliberately small:
 * start one captured child while Tess is active, and terminate only that child when she leaves.
 */
export class TessEntityShutdownInhibitor {
  #child: NodeChildProcess.ChildProcess | null = null;
  #desired = false;

  update(active: boolean): void {
    this.#desired = active;
    if (active) {
      this.#start();
    } else {
      this.stop();
    }
  }

  #start(): void {
    if (this.#child !== null || !this.#desired) return;
    try {
      const child = NodeChildProcess.spawn(
        "systemd-inhibit",
        [
          "--what=shutdown",
          "--who=T3 Code",
          "--why=Tess is active here and is moving her state to another computer",
          "--mode=delay",
          "sleep",
          "infinity",
        ],
        { detached: false, stdio: "ignore" },
      );
      child.once("error", () => {
        if (this.#child === child) this.#child = null;
      });
      child.once("exit", () => {
        if (this.#child === child) this.#child = null;
      });
      child.unref();
      this.#child = child;
    } catch {
      this.#child = null;
    }
  }

  stop(): void {
    this.#desired = false;
    const child = this.#child;
    this.#child = null;
    if (child !== null && child.exitCode === null && !child.killed) {
      child.kill("SIGTERM");
    }
  }
}
