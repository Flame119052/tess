// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- Chromium process and CDP callbacks are the promise-based browser boundary outside the Effect runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import { CdpClient } from "./CdpClient.ts";

export type BrowserOptions = {
  mode: "visible" | "headless";
  stateRoot?: string;
  executable?: string;
};
type Target = { targetId: string; type: string; url: string; title: string };
type TabRefs = {
  refs: Map<string, number>;
  snapshots: Map<string, SnapshotEntry[]>;
  loaderId?: string;
};

export type SnapshotEntry = {
  line: string;
  depth: number;
  role: string;
  name: string;
  value: string;
};

export type SnapshotChange =
  | { type: "insert"; index: number; before: string; after: string }
  | { type: "delete"; index: number; before: string };

export function diffSnapshotLines(
  before: readonly string[],
  after: readonly string[],
): SnapshotChange[] {
  // Suffix LCS lengths: lengths[i][j] is the LCS of before[i:] and after[j:].
  const lengths: number[][] = Array.from({ length: before.length + 1 }, () =>
    Array.from({ length: after.length + 1 }, () => 0),
  );
  for (let i = before.length - 1; i >= 0; i--) {
    for (let j = after.length - 1; j >= 0; j--) {
      lengths[i]![j] =
        before[i] === after[j]
          ? lengths[i + 1]![j + 1]! + 1
          : Math.max(lengths[i + 1]![j]!, lengths[i]![j + 1]!);
    }
  }
  const changes: SnapshotChange[] = [];
  let i = 0;
  let j = 0;
  while (i < before.length && j < after.length) {
    if (before[i] === after[j]) {
      i++;
      j++;
    } else if (lengths[i + 1]![j]! >= lengths[i]![j + 1]!) {
      changes.push({ type: "delete", index: i, before: before[i]! });
      i++;
    } else {
      changes.push({ type: "insert", index: j, before: "", after: after[j]! });
      j++;
    }
  }
  for (; i < before.length; i++) changes.push({ type: "delete", index: i, before: before[i]! });
  for (; j < after.length; j++)
    changes.push({ type: "insert", index: j, before: "", after: after[j]! });
  return changes;
}

const normalizeSearchText = (value: string) =>
  value.toLocaleLowerCase().replace(/\s+/g, " ").trim();

export function snapshotEntryMatches(entry: SnapshotEntry, query: string): boolean {
  const normalized = normalizeSearchText(query);
  if (!normalized) return false;
  const role = normalizeSearchText(entry.role);
  const name = normalizeSearchText(entry.name);
  const value = normalizeSearchText(entry.value);
  const candidates = [
    name,
    role,
    value,
    `${role} ${name}`,
    `${name} ${role}`,
    value ? `${role} ${name} = ${value}` : "",
    value ? `${name} = ${value}` : "",
  ];
  if (candidates.some((candidate) => candidate.includes(normalized))) return true;
  // "Save button" and "button Save" both match a button named Save: every word
  // of the query is either part of the name/value or the role itself.
  return normalized
    .split(" ")
    .every((word) => name.includes(word) || value.includes(word) || role.includes(word));
}

export function findSnapshotEntries(
  entries: readonly SnapshotEntry[],
  query: string,
): SnapshotEntry[] {
  const ancestors: { index: number; depth: number }[] = [];
  const selected = new Set<number>();
  for (const [index, entry] of entries.entries()) {
    while (ancestors.length && ancestors[ancestors.length - 1]!.depth >= entry.depth)
      ancestors.pop();
    if (snapshotEntryMatches(entry, query)) {
      for (const ancestor of ancestors) selected.add(ancestor.index);
      selected.add(index);
    }
    ancestors.push({ index, depth: entry.depth });
  }
  return entries.filter((_entry, index) => selected.has(index));
}
type AxNode = {
  nodeId: string;
  childIds?: string[];
  ignored: boolean;
  role?: { value: string };
  name?: { value: string };
  value?: { value: unknown };
  backendDOMNodeId?: number;
  properties?: { name: string; value: { value: unknown } }[];
};
const interactive = new Set(
  "button link textbox searchbox combobox checkbox radio switch slider spinbutton tab menuitem menuitemcheckbox menuitemradio option treeitem listbox".split(
    " ",
  ),
);
const message = (s: unknown) =>
  String(s ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 320);

/** Local Playwright caches, newest first. DellSSD is retired as a dependency, so it is never a candidate. */
async function localPlaywrightCandidates(): Promise<string[]> {
  const roots = [
    NodePath.join(NodeOS.homedir(), "Library", "Caches", "ms-playwright"),
    NodePath.join(NodeOS.homedir(), ".cache", "ms-playwright"),
  ];
  const candidates: string[] = [];
  for (const root of roots) {
    let entries: string[] = [];
    try {
      entries = await NodeFSP.readdir(root);
    } catch {
      continue;
    }
    for (const entry of entries.sort().reverse()) {
      if (entry.startsWith("chromium_headless_shell-")) {
        candidates.push(
          NodePath.join(root, entry, "chrome-headless-shell-mac-arm64", "chrome-headless-shell"),
          NodePath.join(root, entry, "chrome-mac", "headless_shell"),
          NodePath.join(root, entry, "chrome-linux", "headless_shell"),
        );
      } else if (entry.startsWith("chromium-")) {
        candidates.push(
          NodePath.join(root, entry, "chrome-mac", "Chromium.app", "Contents", "MacOS", "Chromium"),
          NodePath.join(root, entry, "chrome-linux", "chrome"),
        );
      }
    }
  }
  return candidates;
}

// oxlint-disable-next-line effecttsgo/extends-native-error -- promise-based CDP boundary; the service converts this throw into TessBrowserError at its edge.
export class TessBrowserStaleRefError extends Error {
  readonly code = "STALE_REF";
  constructor(ref: string, cause?: unknown) {
    super(
      `Error: ${ref} is stale or not found on the current page. Re-read the page to get fresh references.`,
      { cause },
    );
    this.name = "TessBrowserStaleRefError";
  }
}

const detachedNode = (error: unknown) =>
  error instanceof Error &&
  /node is detached from document|no node with given id|could not find node with given id/i.test(
    error.message,
  );

async function executable(override?: string) {
  const paths = override
    ? [override]
    : [
        process.env.TESS_CHROMIUM,
        ...(await localPlaywrightCandidates()),
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/Applications/Chromium.app/Contents/MacOS/Chromium",
        "/usr/bin/chromium",
        "/usr/bin/chromium-browser",
        "/usr/bin/google-chrome",
        "/snap/bin/chromium",
      ];
  for (const p of paths)
    if (p) {
      try {
        await NodeFSP.access(p, NodeFS.constants.X_OK);
        return p;
      } catch {
        /* next */
      }
    }
  throw new Error("Set TESS_CHROMIUM to a Chrome or Chromium executable");
}

function allowedUrl(value: string) {
  const u = new URL(value);
  if (!(["http:", "https:"].includes(u.protocol) || u.href === "about:blank"))
    throw new Error("Expected an HTTP(S) URL");
  return u.href;
}

export class TessBrowserManager {
  readonly options: BrowserOptions;
  #child: NodeChildProcess.ChildProcess | undefined;
  #exited: Promise<void> | undefined;
  #client: CdpClient | undefined;
  #target: string | undefined;
  #session: string | undefined;
  #clearRefs: (() => void) | undefined;
  #refs = new Map<string, number>();
  #tabRefs = new Map<string, TabRefs>();
  #contexts = new Map<string, string>();
  #launch: Promise<void> | undefined;
  #refSeq = 0;
  #snapshotSeq = 0;
  constructor(options: BrowserOptions) {
    this.options = options;
  }
  get pid() {
    return this.#child?.pid;
  }
  get activeTab() {
    return this.#target;
  }
  get profileDir() {
    return NodePath.join(
      this.options.stateRoot ?? NodePath.join(NodeOS.homedir(), ".tess"),
      "browser-profile",
    );
  }
  #cdp() {
    if (!this.#client) throw new Error("Start Tess's browser first");
    return this.#client;
  }
  #page<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}) {
    if (!this.#session) throw new Error("No active tab");
    return this.#cdp().send<T>(method, params, this.#session);
  }
  async start() {
    if (this.#launch) return this.#launch;
    if (this.#client && this.#child?.exitCode === null && this.#child.signalCode === null) return;
    if (this.#child) await this.close();
    this.#launch = this.#start();
    try {
      await this.#launch;
    } finally {
      this.#launch = undefined;
    }
  }
  async #start() {
    const bin = await executable(this.options.executable);
    const tmp = NodePath.join(this.profileDir, "TessTemp");
    await NodeFSP.mkdir(tmp, { recursive: true, mode: 0o700 });
    await NodeFSP.rm(this.#portFile, { force: true });
    const child = NodeChildProcess.spawn(
      bin,
      [
        `--user-data-dir=${this.profileDir}`,
        "--remote-debugging-address=127.0.0.1",
        "--remote-debugging-port=0",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-background-networking",
        "--disable-sync",
        "--disable-breakpad",
        "--disable-crashpad-for-testing",
        "--use-mock-keychain",
        "--password-store=basic",
        "--window-size=1440,960",
        "--disable-component-update",
        "--disable-extensions",
        ...(this.options.mode === "headless"
          ? ["--headless=new", "--hide-scrollbars", "--disable-gpu"]
          : []),
        "about:blank",
      ],
      {
        env: { ...process.env, TMPDIR: tmp },
        stdio: ["ignore", "ignore", "pipe"],
      },
    );
    this.#child = child;
    this.#exited = new Promise<void>((resolve) => child.once("close", () => resolve()));
    try {
      const url = await this.#endpoint(child, bin);
      this.#client = await CdpClient.connect(url, 45000);
      // A tab closed outside Tess-browser (in Chromium's own UI, say) never
      // passes through closeTab, so drop its refs and snapshots here instead
      // of leaking them for the life of the browser. Chromium only reports
      // targetDestroyed to clients that enabled target discovery.
      this.#client.on("Target.targetDestroyed", undefined, (params) => {
        if (typeof params.targetId === "string") this.#dropDestroyedTab(params.targetId);
      });
      await this.#client.send("Target.setDiscoverTargets", { discover: true });
      const [tab] = await this.listTabs();
      if (tab) await this.switchTab(tab.id);
      else await this.newTab();
    } catch (e) {
      await this.close();
      throw e;
    }
  }
  get #portFile() {
    return NodePath.join(this.profileDir, "DevToolsActivePort");
  }
  // Chromium announces its debugging socket on stderr and writes the same
  // port and browser path to DevToolsActivePort. Read either, so a slow or
  // swallowed log line cannot turn a healthy launch into a timeout.
  async #endpoint(child: NodeChildProcess.ChildProcess, bin: string) {
    const timeout = 120000;
    const deadline = performance.now() + timeout;
    let log = "";
    const collect = (b: Buffer) => {
      log = (log + b.toString()).slice(-8192);
    };
    child.stderr!.on("data", collect);
    try {
      while (performance.now() < deadline) {
        if (child.exitCode !== null || child.signalCode !== null)
          throw new Error(`Chromium exited at startup (${bin}): ${log.slice(-600)}`);
        const announced = log.match(
          /DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[\w-]+)/,
        );
        if (announced?.[1]) return announced[1];
        const file = await NodeFSP.readFile(this.#portFile, "utf8").catch(() => "");
        const [port, path] = file.split("\n").map((line) => line.trim());
        if (port && path) return `ws://127.0.0.1:${port}${path}`;
        await NodeTimersPromises.setTimeout(10);
      }
      throw new Error(
        `Chromium startup timed out after ${timeout} ms (${bin}; no DevToolsActivePort in ${this.profileDir}): ${log.slice(-1200)}`,
      );
    } finally {
      child.stderr!.off("data", collect);
      child.stderr!.resume();
    }
  }
  async close() {
    const child = this.#child;
    if (!child) return;
    try {
      await this.#client?.send("Browser.close", {}, undefined, 1000);
    } catch {
      /* already closed */
    }
    this.#client?.close();
    this.#client = undefined;
    const waitExit = async (ms: number) => {
      const timer = AbortSignal.timeout(ms);
      return Promise.race([
        this.#exited!.then(() => true),
        new Promise<false>((r) => timer.addEventListener("abort", () => r(false), { once: true })),
      ]);
    };
    if (!(await waitExit(2000))) {
      child.kill("SIGTERM");
      if (!(await waitExit(2000))) child.kill("SIGKILL");
    }
    await this.#exited;
    this.#clearRefs?.();
    this.#refs.clear();
    this.#tabRefs.clear();
    this.#contexts.clear();
    this.#target = this.#session = this.#child = undefined;
  }
  #dropDestroyedTab(targetId: string) {
    this.#tabRefs.delete(targetId);
    this.#contexts.delete(targetId);
    if (targetId === this.#target) {
      this.#refs.clear();
      this.#clearRefs?.();
      this.#clearRefs = undefined;
      this.#target = undefined;
      this.#session = undefined;
    }
  }
  async listTabs() {
    const { targetInfos } = await this.#cdp().send<{ targetInfos: Target[] }>("Target.getTargets");
    return targetInfos
      .filter((t) => t.type === "page")
      .map((t) => ({
        id: t.targetId,
        url: t.url,
        title: t.title,
        active: t.targetId === this.#target,
      }));
  }
  async switchTab(id: string) {
    if (id === this.#target && this.#session) return;
    const c = this.#cdp();
    const { sessionId } = await c.send<{ sessionId: string }>("Target.attachToTarget", {
      targetId: id,
      flatten: true,
    });
    const old = this.#session;
    this.#clearRefs?.();
    const state: TabRefs = this.#tabRefs.get(id) ?? {
      refs: new Map<string, number>(),
      snapshots: new Map<string, SnapshotEntry[]>(),
    };
    this.#tabRefs.set(id, state);
    this.#refs = state.refs;
    this.#target = id;
    this.#session = sessionId;
    this.#clearRefs = c.on("Page.frameNavigated", sessionId, (p) => {
      const frame = p.frame as { parentId?: string; loaderId?: string };
      if (!frame.parentId) {
        if (state.loaderId !== undefined && state.loaderId !== frame.loaderId) {
          state.refs.clear();
          state.snapshots.clear();
        }
        if (frame.loaderId === undefined) {
          delete state.loaderId;
        } else {
          state.loaderId = frame.loaderId;
        }
      }
    });
    await Promise.all([
      c.send("Page.enable", {}, sessionId),
      c.send("Page.setLifecycleEventsEnabled", { enabled: true }, sessionId),
      c.send("Target.activateTarget", { targetId: id }),
      ...(old ? [c.send("Target.detachFromTarget", { sessionId: old }).catch(() => {})] : []),
    ]);
    const { frameTree } = await c.send<{ frameTree: { frame: { loaderId: string } } }>(
      "Page.getFrameTree",
      {},
      sessionId,
    );
    if (state.loaderId !== undefined && state.loaderId !== frameTree.frame.loaderId) {
      state.refs.clear();
      state.snapshots.clear();
    }
    state.loaderId = frameTree.frame.loaderId;
  }
  async newTab(url = "about:blank", { privateContext = false } = {}) {
    allowedUrl(url);
    const browserContextId = privateContext
      ? (
          await this.#cdp().send<{ browserContextId: string }>("Target.createBrowserContext", {
            disposeOnDetach: true,
          })
        ).browserContextId
      : undefined;
    let id: string | undefined;
    try {
      const { targetId } = await this.#cdp().send<{ targetId: string }>("Target.createTarget", {
        url: "about:blank",
        browserContextId,
      });
      id = targetId;
      if (browserContextId) this.#contexts.set(id, browserContextId);
      await this.switchTab(id);
      if (url !== "about:blank") await this.open(url);
      return id;
    } catch (e) {
      if (id) await this.closeTab(id).catch(() => {});
      else if (browserContextId)
        await this.#cdp()
          .send("Target.disposeBrowserContext", { browserContextId })
          .catch(() => {});
      throw e;
    }
  }
  async closeTab(id = this.#target) {
    if (!id || !(await this.listTabs()).some((t) => t.id === id)) throw new Error("Unknown tab");
    if (id === this.#target) {
      const other = (await this.listTabs()).find((t) => t.id !== id);
      if (other) await this.switchTab(other.id);
      else await this.newTab();
    }
    const browserContextId = this.#contexts.get(id);
    if (browserContextId) {
      await this.#cdp().send("Target.disposeBrowserContext", {
        browserContextId,
      });
      this.#contexts.delete(id);
    } else await this.#cdp().send("Target.closeTarget", { targetId: id });
    this.#tabRefs.delete(id);
    // Chromium drops the target from Target.getTargets a beat after it
    // acknowledges the close, so wait for the tab to actually go away.
    const deadline = performance.now() + 5000;
    while ((await this.listTabs()).some((t) => t.id === id)) {
      if (performance.now() > deadline) throw new Error("Tab did not close");
      await NodeTimersPromises.setTimeout(10);
    }
  }
  async open(url: string) {
    const start = performance.now();
    const seen = new Set<string>();
    let expected: string | undefined;
    let ready!: () => void;
    const event = new Promise<void>((r) => {
      ready = r;
    });
    const off = this.#cdp().on("Page.lifecycleEvent", this.#session, (p) => {
      if (p.name !== "DOMContentLoaded") return;
      const key = `${p.frameId}:${p.loaderId}`;
      seen.add(key);
      if (key === expected) ready();
    });
    let timer: NodeJS.Timeout | undefined;
    try {
      const nav = await this.#page<{
        loaderId?: string;
        frameId: string;
        errorText?: string;
      }>("Page.navigate", { url: allowedUrl(url) });
      if (nav.errorText) throw new Error(`Navigation failed: ${nav.errorText}`);
      // Clear only once the navigation has succeeded, so a failed load keeps
      // the refs and snapshot baseline of the page that is still showing.
      this.#refs.clear();
      if (this.#target) this.#tabRefs.get(this.#target)?.snapshots.clear();
      expected = `${nav.frameId}:${nav.loaderId}`;
      if (nav.loaderId && !seen.has(expected))
        await Promise.race([
          event,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("DOMContentLoaded timed out")), 12000);
          }),
        ]);
      await NodeTimersPromises.setTimeout(20);
      return {
        ...(await this.evaluate<{ title: string; url: string }>(
          "({title:document.title,url:location.href})",
        )),
        latencyMs: performance.now() - start,
      };
    } finally {
      off();
      clearTimeout(timer);
    }
  }
  async evaluate<T = unknown>(expression: string): Promise<T> {
    if (!this.#session) throw new Error("No active tab");
    return this.#evaluate<T>(expression, this.#session);
  }
  async evaluateInTab<T = unknown>(id: string, expression: string): Promise<T> {
    if (id === this.#target) return this.evaluate<T>(expression);
    const c = this.#cdp(),
      { sessionId } = await c.send<{ sessionId: string }>("Target.attachToTarget", {
        targetId: id,
        flatten: true,
      });
    try {
      return await this.#evaluate<T>(expression, sessionId);
    } finally {
      await c.send("Target.detachFromTarget", { sessionId }).catch(() => {});
    }
  }
  async #evaluate<T>(expression: string, session: string): Promise<T> {
    const r = await this.#cdp().send<{
      result: { value: T };
      exceptionDetails?: { exception?: { description?: string }; text: string };
    }>("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, session);
    if (r.exceptionDetails)
      throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  }
  async read({ since }: { since?: string } = {}) {
    const snapshot = await this.#readSnapshot(since === undefined ? {} : { since });
    return {
      ...snapshot.doc,
      tree: snapshot.diff ? "" : snapshot.entries.map((entry) => entry.line).join("\n"),
      truncated: snapshot.truncated,
      snapshotId: snapshot.snapshotId,
      ...(snapshot.diff ? { diff: snapshot.diff } : {}),
    };
  }
  async #readSnapshot({ since }: { since?: string } = {}) {
    const state = this.#target ? this.#tabRefs.get(this.#target) : undefined;
    if (!state) throw new Error("No active tab");
    const previous = since === undefined ? undefined : state.snapshots.get(since);
    if (since !== undefined && previous === undefined)
      throw new Error("Snapshot is stale or not found on the current tab");
    const [doc, { nodes }] = await Promise.all([
      this.evaluate<{ title: string; url: string }>("({title:document.title,url:location.href})"),
      this.#page<{ nodes: AxNode[] }>("Accessibility.getFullAXTree"),
    ]);
    const liveNodes = new Set(
      nodes
        .filter(
          (node) =>
            !node.ignored &&
            !node.properties?.some(
              (property) => property.name === "disabled" && property.value.value === true,
            ),
        )
        .map((node) => node.backendDOMNodeId),
    );
    for (const [ref, node] of this.#refs) {
      if (!liveNodes.has(node)) this.#refs.delete(ref);
    }
    const refsByNode = new Map([...this.#refs].map(([ref, node]) => [node, ref]));
    const byId = new Map(nodes.map((n) => [n.nodeId, n]));
    const entries: SnapshotEntry[] = [];
    const walk = (node: AxNode, depth: number, parentName = "") => {
      if (entries.length >= 350) return;
      const role = node.role?.value ?? "",
        name = message(node.name?.value);
      const value = message(node.value?.value);
      const disabled = node.properties?.some(
        (p) => p.name === "disabled" && p.value.value === true,
      );
      const action =
        interactive.has(role) ||
        node.properties?.some(
          (p) => p.name === "focusable" && p.value.value === true && role !== "RootWebArea",
        );
      const omit =
        node.ignored ||
        ["RootWebArea", "InlineTextBox", "none"].includes(role) ||
        (!action && (!name || (role === "StaticText" && name === parentName)));
      if (!omit) {
        const ref =
          action && !disabled && node.backendDOMNodeId
            ? (refsByNode.get(node.backendDOMNodeId) ?? `b${++this.#refSeq}`)
            : "";
        if (ref) this.#refs.set(ref, node.backendDOMNodeId!);
        entries.push({
          // The printed indent stays capped for display, but the entry keeps
          // the tree depth so find can still walk ancestors past six levels.
          line: `${"  ".repeat(Math.min(depth, 6))}${ref ? `[${ref}] ` : ""}${role} ${name}${value ? ` = ${value}` : ""}${disabled ? " (disabled)" : ""}`.trimEnd(),
          depth,
          role,
          name,
          value,
        });
      }
      for (const id of node.childIds ?? []) {
        const child = byId.get(id);
        if (child) walk(child, depth + Number(!omit), !omit && name ? name : parentName);
      }
    };
    if (nodes[0]) walk(nodes[0], 0);
    const snapshotId = `s${++this.#snapshotSeq}`;
    state.snapshots.set(snapshotId, entries);
    if (state.snapshots.size > 10) state.snapshots.delete(state.snapshots.keys().next().value!);
    const lines = entries.map((entry) => entry.line);
    return {
      doc,
      entries,
      truncated: lines.length >= 350,
      snapshotId,
      diff: previous
        ? {
            from: since!,
            changes: diffSnapshotLines(
              previous.map((entry) => entry.line),
              lines,
            ),
          }
        : undefined,
    };
  }
  async find(query: string) {
    if (!query.trim()) throw new Error("Search query is required");
    const snapshot = await this.#readSnapshot();
    return {
      ...snapshot.doc,
      tree: findSnapshotEntries(snapshot.entries, query)
        .map((entry) => entry.line)
        .join("\n"),
      truncated: snapshot.truncated,
      snapshotId: snapshot.snapshotId,
    };
  }
  #backend(ref: string) {
    const id = this.#refs.get(ref);
    if (!id) throw new TessBrowserStaleRefError(ref);
    return id;
  }
  async click(ref: string) {
    try {
      return await this.#click(ref);
    } catch (error) {
      if (detachedNode(error)) throw new TessBrowserStaleRefError(ref, error);
      throw error;
    }
  }
  async #click(ref: string) {
    const backendNodeId = this.#backend(ref);
    await this.#page("DOM.scrollIntoViewIfNeeded", { backendNodeId });
    const { object } = await this.#page<{ object: { objectId: string } }>("DOM.resolveNode", {
      backendNodeId,
    });
    try {
      const { model } = await this.#page<{ model: { border: number[] } }>("DOM.getBoxModel", {
        backendNodeId,
      });
      const q = model.border;
      if (q.length < 8) throw new Error("Control has no clickable box");
      const x = (q[0]! + q[2]! + q[4]! + q[6]!) / 4,
        y = (q[1]! + q[3]! + q[5]! + q[7]!) / 4;
      const { result } = await this.#page<{ result: { value: boolean } }>(
        "Runtime.callFunctionOn",
        {
          objectId: object.objectId,
          functionDeclaration:
            "function(x,y){const hit=this.getRootNode().elementFromPoint(x,y);return this===hit||this.contains(hit)}",
          arguments: [{ value: x }, { value: y }],
          returnByValue: true,
        },
      );
      if (!result.value) throw new Error("Control is obscured; refusing to click another element");
      for (const type of ["mousePressed", "mouseReleased"])
        await this.#page("Input.dispatchMouseEvent", {
          type,
          x,
          y,
          button: "left",
          clickCount: 1,
        });
    } finally {
      await this.#page("Runtime.releaseObject", {
        objectId: object.objectId,
      }).catch(() => {});
    }
  }
  async type(ref: string, text: string, { submit = false } = {}) {
    try {
      return await this.#type(ref, text, { submit });
    } catch (error) {
      if (detachedNode(error)) throw new TessBrowserStaleRefError(ref, error);
      throw error;
    }
  }
  async #type(ref: string, text: string, { submit = false } = {}) {
    const backendNodeId = this.#backend(ref);
    await this.#page("DOM.focus", { backendNodeId });
    const editable = await this.evaluate<boolean>(
      "(()=>{let e=document.activeElement;while(e?.shadowRoot?.activeElement)e=e.shadowRoot.activeElement;return !!e&&(e.isContentEditable||e.matches('textarea:not(:read-only),input:not(:read-only)'))})()",
    );
    if (!editable) throw new Error("Ref is not an editable field");
    await this.#page("Input.insertText", { text });
    if (submit)
      for (const type of ["keyDown", "keyUp"])
        await this.#page("Input.dispatchKeyEvent", {
          type,
          key: "Enter",
          code: "Enter",
          windowsVirtualKeyCode: 13,
          ...(type === "keyDown" ? { text: "\r" } : {}),
        });
  }
  async scroll(direction: "up" | "down" | "left" | "right", amount = 550) {
    if (
      !["up", "down", "left", "right"].includes(direction) ||
      !Number.isFinite(amount) ||
      amount < 0
    )
      throw new Error("Invalid scroll");
    const n = Math.min(amount, 10000) * (["up", "left"].includes(direction) ? -1 : 1);
    return this.evaluate(
      `(()=>{window.scrollBy({${["up", "down"].includes(direction) ? "top" : "left"}:${n},behavior:"instant"});return {x:scrollX,y:scrollY}})()`,
    );
  }
  async screenshot({ fullPage = false } = {}) {
    const metrics = fullPage
      ? await this.#page<{ cssContentSize: { width: number; height: number } }>(
          "Page.getLayoutMetrics",
        )
      : null;
    if (metrics && metrics.cssContentSize.width * metrics.cssContentSize.height > 40000000)
      throw new Error("Full page exceeds 40 megapixels");
    const { data } = await this.#page<{ data: string }>("Page.captureScreenshot", {
      format: "png",
      captureBeyondViewport: fullPage,
      ...(metrics ? { clip: { x: 0, y: 0, ...metrics.cssContentSize, scale: 1 } } : {}),
    });
    return Buffer.from(data, "base64");
  }
}
