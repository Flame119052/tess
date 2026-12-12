// oxlint-disable effecttsgo/global-date -- Local activity hours must use the host time zone.
import type { WorkerRecord, WorkerTransition } from "./WorkerCoordinator.ts";

export type Announcement = { text: string; urgent: boolean; handles: string[]; at: number };

export type QuietHours = { startHour: number; endHour: number; allowUrgent?: boolean };

export type TrackerOptions = {
  speak: (announcement: Announcement) => void | Promise<void>;
  now?: () => number;
  /** At most one non-urgent interruption per window (Issue #7: one per 10 minutes). */
  cooldownMs?: number;
  quietHours?: QuietHours | null;
  hourOf?: (ms: number) => number;
  /** "tess": only workers Tess started. "all": also threads she saw running. */
  narrate?: "tess" | "all";
};

type Salience = "urgent" | "normal" | "ignore";

const REQUEST_KINDS: Record<string, string> = {
  command: "to run a command",
  "file-change": "to change files",
  "file-read": "to read a file",
  permission: "to continue",
  "mcp-elicitation": "to use a tool",
};

/** Makes worker text safe to say aloud: no links, ids, hashes, markdown, or long paths. */
export function toSpeech(text: string | null | undefined): string {
  if (!text) return "";
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/\bhttps?:\/\/\S+/gi, " ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, " ")
    .replace(/\b(?:thread|run|msg|message|task|node|item|req)[-_:][\w-]{4,}\b/gi, " ")
    .replace(/\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/gi, " ")
    .replace(/(?:~|\.{1,2})?\/?(?:[\w.-]+\/)+([\w-]+)\.[a-z0-9]{1,5}\b/gi, "$1")
    .replace(/(?:~|\/)(?:[\w.-]+\/)+([\w.-]+)/g, "$1")
    .replace(/^\s{0,3}(?:#{1,6}|[-*+]|\d+\.)\s+/gm, "")
    .replace(/[*#>|]/g, "")
    .replace(/_/g, " ")
    .replace(/\(\s*\)/g, "")
    .replace(/\s+([,.!?;:)])/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function sentences(text: string): string[] {
  return (text.match(/[^.!?]+[.!?]+(?=\s|$)|[^.!?]+$/g) ?? [])
    .map((s) => s.trim())
    .filter((s) => s.length > 1);
}

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const space = cut.lastIndexOf(" ");
  return `${(space > max / 2 ? cut.slice(0, space) : cut).replace(/[,;:]$/, "")}…`;
}

function endWith(text: string, mark: "." | "?"): string {
  return /[.!?…]$/.test(text) ? text : `${text}${mark}`;
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** The worker's closing line. Briefs ask for two closing sentences: what changed, then how it was checked. */
function closingSentence(summary: string | null): string | null {
  if (!summary) return null;
  const paragraphs = summary
    .split(/\n\s*\n/)
    .map((p) => toSpeech(p))
    .filter((p) => sentences(p).length > 0);
  const last = paragraphs.at(-1);
  if (!last) return null;
  const parts = sentences(last);
  return parts.length === 0
    ? null
    : endWith(clip(parts.length >= 2 ? parts.at(-2)! : parts[0]!, 160), ".");
}

export function subjectOf(worker: WorkerRecord): string {
  const noun = /\b(fix|bug|issue|error|crash|broken|regression)\b/i.test(
    worker.task ?? worker.title,
  )
    ? "fix"
    : "task";
  const where = worker.environmentId === null ? "" : ` on ${worker.machine}`;
  return worker.spokenProject === "another project"
    ? `A ${noun} in another project${where}`
    : `The ${worker.spokenProject} ${noun}${where}`;
}

/** One or two spoken sentences for a worker that just reached `phase`. */
export function describe(worker: WorkerRecord): string {
  const subject = subjectOf(worker);
  const blocker = toSpeech(worker.blocker);
  switch (worker.phase) {
    case "completed": {
      const closing = closingSentence(worker.summary);
      if (closing) return `${subject} is done. ${capitalize(closing)}`;
      const files = worker.filesChanged.length;
      return `${subject} is done. ${files > 0 ? `It changed ${files === 1 ? "one file" : `${files} files`}.` : "Ask me if you want the details."}`;
    }
    case "failed":
      return blocker
        ? `${subject} hit a problem: ${endWith(clip(blocker, 120), ".")} Want me to try again?`
        : `${subject} failed. Want me to try again?`;
    case "waiting_for_approval": {
      const kind = REQUEST_KINDS[blocker.toLowerCase()];
      if (kind || !blocker) return `${subject} needs your OK ${kind ?? "to continue"}.`;
      return `${subject} needs your OK: ${endWith(clip(blocker, 100), ".")}`;
    }
    case "needs_input":
      return blocker
        ? `${subject} has a question: ${endWith(clip(blocker, 140), "?")}`
        : `${subject} has a question for you.`;
    case "stopped":
      return `${subject} stopped.`;
    default:
      return `${subject} is working.`;
  }
}

function numberWord(n: number): string {
  return ["no", "one", "two", "three", "four", "five", "six"][n] ?? String(n);
}

function listNames(names: string[]): string {
  return names.length <= 1
    ? (names[0] ?? "")
    : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/**
 * Turns worker transitions into short spoken updates. Approvals, questions and failures speak at
 * once; finished work speaks at most once per cooldown and waits out quiet hours, then comes as one digest.
 */
export class ProactiveProgressTracker {
  #speak: TrackerOptions["speak"];
  #now: () => number;
  #cooldownMs: number;
  #quiet: QuietHours | null;
  #hourOf: (ms: number) => number;
  #narrate: "tess" | "all";
  #lastNormalAt = -Infinity;
  #lastSaid = new Map<string, string>();
  #pending = new Map<string, { worker: WorkerRecord; urgent: boolean }>();

  constructor(options: TrackerOptions) {
    this.#speak = options.speak;
    this.#now = options.now ?? Date.now;
    this.#cooldownMs = options.cooldownMs ?? 10 * 60_000;
    this.#quiet = options.quietHours ?? null;
    this.#hourOf = options.hourOf ?? ((ms) => new Date(ms).getHours());
    this.#narrate = options.narrate ?? "tess";
  }

  salience(transition: WorkerTransition): Salience {
    if (this.#narrate === "tess" && transition.worker.origin !== "tess") return "ignore";
    switch (transition.to) {
      case "waiting_for_approval":
      case "needs_input":
      case "failed":
        return "urgent";
      case "completed":
        return "normal";
      default:
        return "ignore";
    }
  }

  isQuiet(at = this.#now()): boolean {
    if (!this.#quiet) return false;
    const hour = this.#hourOf(at);
    const { startHour, endHour } = this.#quiet;
    return startHour > endHour
      ? hour >= startHour || hour < endHour
      : hour >= startHour && hour < endHour;
  }

  pending(): WorkerRecord[] {
    return [...this.#pending.values()].map((entry) => entry.worker);
  }

  setQuietHours(quietHours: QuietHours | null): void {
    this.#quiet = quietHours;
  }

  /** Feed every coordinator transition here. Returns what was said now, if anything. */
  handle(transition: WorkerTransition): Announcement | null {
    const { worker } = transition;
    this.#pending.delete(worker.handle);
    const salience = this.salience(transition);
    if (salience === "ignore") {
      if (transition.to === "running" || transition.to === "starting")
        this.#lastSaid.delete(worker.handle);
      return null;
    }
    const fingerprint = `${worker.phase}|${worker.blocker ?? ""}`;
    if (this.#lastSaid.get(worker.handle) === fingerprint) return null;

    const now = this.#now();
    const urgent = salience === "urgent";
    const held = urgent
      ? this.isQuiet(now) && this.#quiet?.allowUrgent === false
      : this.isQuiet(now) || now - this.#lastNormalAt < this.#cooldownMs;
    if (held) {
      this.#pending.set(worker.handle, { worker: { ...worker }, urgent });
      return null;
    }
    if (!urgent) this.#lastNormalAt = now;
    this.#lastSaid.set(worker.handle, fingerprint);
    return this.#say({ text: describe(worker), urgent, handles: [worker.handle], at: now });
  }

  /** Call on each poll. Says the held updates as one digest once the gate opens. */
  flush(): Announcement | null {
    if (this.#pending.size === 0) return null;
    const now = this.#now();
    const quiet = this.isQuiet(now);
    const entries = [...this.#pending.values()];
    const urgentReady = entries.filter(
      (e) => e.urgent && !(quiet && this.#quiet?.allowUrgent === false),
    );
    const normalReady =
      quiet || now - this.#lastNormalAt < this.#cooldownMs ? [] : entries.filter((e) => !e.urgent);
    const ready = [...urgentReady, ...normalReady];
    if (ready.length === 0) return null;

    for (const entry of ready) {
      this.#pending.delete(entry.worker.handle);
      this.#lastSaid.set(
        entry.worker.handle,
        `${entry.worker.phase}|${entry.worker.blocker ?? ""}`,
      );
    }
    if (normalReady.length > 0) this.#lastNormalAt = now;
    return this.#say({
      text: this.#digest(ready.map((entry) => entry.worker)),
      urgent: urgentReady.length > 0,
      handles: ready.map((entry) => entry.worker.handle),
      at: now,
    });
  }

  #digest(workers: WorkerRecord[]): string {
    if (workers.length === 1) return describe(workers[0]!);
    const done = workers.filter((w) => w.phase === "completed");
    const blocked = workers.filter((w) => w.phase !== "completed");
    const parts: string[] = [];
    if (done.length === 1) parts.push(`${subjectOf(done[0]!)} is done.`);
    else if (done.length > 1) {
      parts.push(
        `${capitalize(numberWord(done.length))} tasks finished: ${listNames(done.map((w) => w.spokenProject))}.`,
      );
    }
    if (blocked.length > 0) {
      parts.push(
        `${listNames(blocked.map((w) => w.spokenProject))} ${blocked.length === 1 ? "is" : "are"} waiting on you.`,
      );
    } else {
      parts.push("Ask me if you want the details.");
    }
    return parts.join(" ");
  }

  #say(announcement: Announcement): Announcement {
    void Promise.resolve(this.#speak(announcement)).catch(() => {});
    return announcement;
  }
}
