// @effect-diagnostics globalDate:skip-file -- pure synchronous scene-layout engine; element version stamps are not Effect time.
export type Kind = "concept" | "system" | "decision" | "action" | "note";
export type Board = { title: string; theme?: "light" | "dark" };
export type DiagramNode = {
  id: string;
  label: string;
  kind: Kind;
  group?: string | undefined;
};
export type Connection = { from: string; to: string; label?: string | undefined };
export type Group = { id: string; label: string; nodeIds: readonly string[] };
export type Box = { x: number; y: number; width: number; height: number };
type Point = [number, number];
type Binding = {
  elementId: string;
  focus: number;
  gap: number;
  fixedPoint: Point;
};
type ElementType = "rectangle" | "diamond" | "ellipse" | "text" | "arrow";
export type SceneElement = Box & {
  id: string;
  type: ElementType;
  angle: number;
  strokeColor: string;
  backgroundColor: string;
  fillStyle: "solid";
  strokeWidth: number;
  strokeStyle: "solid" | "dashed";
  roughness: number;
  opacity: number;
  groupIds: string[];
  frameId: null;
  index: string;
  roundness: { type: number } | null;
  seed: number;
  version: number;
  versionNonce: number;
  isDeleted: false;
  boundElements: { id: string; type: "text" | "arrow" }[];
  updated: number;
  link: null;
  locked: boolean;
  text?: string;
  originalText?: string;
  fontSize?: number;
  fontFamily?: number;
  textAlign?: "left" | "center";
  verticalAlign?: "top" | "middle";
  containerId?: string | null;
  autoResize?: boolean;
  lineHeight?: number;
  points?: Point[];
  startBinding?: Binding;
  endBinding?: Binding;
  startArrowhead?: null;
  endArrowhead?: "arrow";
  lastCommittedPoint?: null;
  elbowed?: false;
};
export type Scene = {
  type: "excalidraw";
  version: 2;
  source: string;
  elements: SceneElement[];
  appState: {
    name: string;
    theme: "light" | "dark";
    viewBackgroundColor: string;
    gridSize: null;
  };
  files: Record<string, never>;
};
const styles = {
  concept: ["ellipse", "#2c6157", "#e5f2e9"],
  system: ["rectangle", "#31566f", "#e1eff5"],
  decision: ["diamond", "#80562a", "#f9ecd1"],
  action: ["rectangle", "#365f4a", "#e1f1df"],
  note: ["rectangle", "#805445", "#fae8df"],
} as const;
const darkFill: Record<Kind, string> = {
  concept: "#20463e",
  system: "#203e50",
  decision: "#513f23",
  action: "#264331",
  note: "#4a342c",
};
function checkId(id: string) {
  if (typeof id !== "string" || !/^[\w-]{1,64}$/.test(id))
    throw new Error("Use a 1-64 character ID: letters, numbers, hyphens or underscores");
  return id;
}
function label(s: string) {
  if (typeof s !== "string" || !s.trim() || s.trim().length > 180)
    throw new Error("Expected a label of 1-180 characters");
  return s.trim();
}
function hash(s: string) {
  let v = 2166136261;
  for (const c of s) v = Math.imul(v ^ c.charCodeAt(0), 16777619);
  return v >>> 1 || 1;
}
const chars = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
function index(n: number) {
  return n < 62 ? "a" + chars[n] : "b" + chars[Math.floor((n - 62) / 62)] + chars[(n - 62) % 62];
}
function wrap(s: string, limit: number) {
  const lines: string[] = [""];
  for (const word of s.replace(/\s+/g, " ").split(" ")) {
    for (let i = 0; i < word.length; i += limit) {
      const part = word.slice(i, i + limit),
        last = lines.length - 1;
      if (!lines[last]) lines[last] = part;
      else if (lines[last].length + 1 + part.length <= limit) lines[last] += " " + part;
      else lines.push(part);
    }
  }
  return lines;
}
function bounds(boxes: Box[]): Box {
  const x = Math.min(...boxes.map((b) => b.x)),
    y = Math.min(...boxes.map((b) => b.y));
  return {
    x,
    y,
    width: Math.max(...boxes.map((b) => b.x + b.width)) - x,
    height: Math.max(...boxes.map((b) => b.y + b.height)) - y,
  };
}
const intersects = (a: Box, b: Box) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
// Back edges do not increase rank. Remaining edges form a DAG, even for cyclic spoken ideas.
function layers(ids: string[], edges: [string, string][]) {
  const active = new Set<string>(),
    done = new Set<string>(),
    order: string[] = [];
  const children = new Map(ids.map((k) => [k, [] as string[]]));
  for (const [a, b] of edges) if (a !== b && children.has(b)) children.get(a)?.push(b);
  const visit = (k: string) => {
    if (done.has(k) || active.has(k)) return;
    active.add(k);
    for (const v of children.get(k)!) visit(v);
    active.delete(k);
    done.add(k);
    order.unshift(k);
  };
  ids.forEach(visit);
  const rank = new Map(ids.map((k) => [k, 0])),
    seen = new Set<string>();
  for (const k of order) {
    seen.add(k);
    for (const v of children.get(k)!)
      if (!seen.has(v)) rank.set(v, Math.max(rank.get(v)!, rank.get(k)! + 1));
  }
  const result: string[][] = [];
  for (const k of ids) (result[rank.get(k)!] ??= []).push(k);
  return result;
}
function pack<T extends Box>(cols: string[][], items: Map<string, T>, gapX: number, gapY: number) {
  const heights = cols.map((col) =>
    col.reduce((sum, k) => sum + items.get(k)!.height, (col.length - 1) * gapY),
  );
  const height = Math.max(0, ...heights);
  let x = 0;
  cols.forEach((col, i) => {
    const width = Math.max(...col.map((k) => items.get(k)!.width));
    let y = (height - (heights[i] ?? 0)) / 2;
    for (const k of col) {
      const b = items.get(k)!;
      b.x = x + (width - b.width) / 2;
      b.y = y;
      y += b.height + gapY;
    }
    x += width + gapX;
  });
  return { width: Math.max(0, x - gapX), height };
}

function route(a: Box, b: Box, obstacles: Box[], i: number): Point[] {
  const s: Point = [a.x + a.width + 2, a.y + a.height / 2],
    t: Point = [b.x - 3, b.y + b.height / 2];
  const out = s[0] + 12,
    into = t[0] - 12,
    mid = (s[0] + t[0]) / 2;
  const segmentClear = (p: Point, q: Point) =>
    !obstacles.some((r) =>
      intersects(r, {
        x: Math.min(p[0], q[0]) - 1,
        y: Math.min(p[1], q[1]) - 1,
        width: Math.abs(p[0] - q[0]) + 2,
        height: Math.abs(p[1] - q[1]) + 2,
      }),
    );
  const candidates: Point[][] = [];
  if (t[0] > s[0]) candidates.push([s, [mid, s[1]], [mid, t[1]], t]);
  const ys = obstacles
    .flatMap((r) => [r.y - 12 - (i % 5) * 3, r.y + r.height + 12 + (i % 5) * 3])
    .sort(
      (a, b) => Math.abs(a - s[1]) + Math.abs(a - t[1]) - Math.abs(b - s[1]) - Math.abs(b - t[1]),
    );
  for (const y of ys) candidates.push([s, [out, s[1]], [out, y], [into, y], [into, t[1]], t]);
  const path =
    candidates.find((ps) => ps.every((p, j) => !j || segmentClear(ps[j - 1]!, p))) ??
    candidates.at(-1)!;
  return path.filter((p, j) => !j || p[0] !== path[j - 1]![0] || p[1] !== path[j - 1]![1]);
}

export class ExcalidrawSceneEngine {
  #nodes = new Map<string, DiagramNode>();
  #groups = new Map<string, string>();
  #edges = new Map<string, Connection>();
  #board: Required<Board> = { title: "Untitled board", theme: "light" };
  #versions = new Map<string, { signature: string; version: number; updated: number }>();
  fork() {
    const next = new ExcalidrawSceneEngine();
    next.#board = { ...this.#board };
    next.#nodes = new Map([...this.#nodes].map(([k, v]) => [k, { ...v }]));
    next.#edges = new Map(this.#edges);
    next.#groups = new Map(this.#groups);
    next.#versions = new Map(this.#versions);
    return next;
  }
  startBoard({ title, theme = "light" }: Board) {
    if (!["light", "dark"].includes(theme)) throw new Error("Invalid theme");
    this.#board = { title: label(title), theme };
    this.#nodes.clear();
    this.#edges.clear();
    this.#groups.clear();
    this.#versions.clear();
  }
  #node(id: string) {
    const n = this.#nodes.get(checkId(id));
    if (!n) throw new Error(`Unknown node ${id}`);
    return n;
  }
  #store(n: DiagramNode) {
    checkId(n.id);
    if (!Object.hasOwn(styles, n.kind)) throw new Error("Invalid node kind");
    const clean = label(n.label);
    if (n.group) {
      checkId(n.group);
      if (!this.#groups.has(n.group)) this.#groups.set(n.group, n.group);
    }
    this.#nodes.set(n.id, { ...n, label: clean });
  }
  addNode(n: DiagramNode) {
    if (this.#nodes.has(n.id) || this.#nodes.size >= 128)
      throw new Error("Duplicate node or board is full");
    this.#store(n);
  }
  updateNode(
    n: Partial<Omit<DiagramNode, "group">> & {
      id: string;
      group?: string | null;
    },
  ) {
    const old = this.#node(n.id);
    this.#store({
      ...old,
      ...n,
      group: n.group === null ? undefined : (n.group ?? old.group),
    });
  }
  removeNode({ id }: { id: string }) {
    this.#node(id);
    this.#nodes.delete(id);
    for (const [k, e] of this.#edges) if (e.from === id || e.to === id) this.#edges.delete(k);
  }
  connect(e: Connection) {
    this.#node(e.from);
    this.#node(e.to);
    if (e.from === e.to) throw new Error("A connection needs two distinct nodes");
    const key = `${e.from}:${e.to}`;
    if (!this.#edges.has(key) && this.#edges.size >= 256) throw new Error("Too many connections");
    this.#edges.set(key, { ...e, label: e.label ? label(e.label) : undefined });
  }
  groupNodes({ id, label: title, nodeIds }: Group) {
    checkId(id);
    const members = nodeIds.map((k) => this.#node(k));
    this.#groups.set(id, label(title));
    for (const n of this.#nodes.values()) if (n.group === id) delete n.group;
    for (const n of members) n.group = id;
  }
  regroupAndLayout(): Scene {
    const dark = this.#board.theme === "dark",
      ink = dark ? "#e9f2eb" : "#1c3335",
      paper = dark ? "#142125" : "#fcfaf3";
    const scene: Scene = {
      type: "excalidraw",
      version: 2,
      source: "https://excalidraw.com",
      elements: [],
      appState: {
        name: this.#board.title,
        theme: this.#board.theme,
        viewBackgroundColor: paper,
        gridSize: null,
      },
      files: {},
    };
    const nodes = this.#nodes,
      blockOf = (n: DiagramNode) => (n.group ? `g:${n.group}` : `n:${n.id}`);
    const blocks = new Map<string, { keys: string[] } & Box>(),
      boxes = new Map<string, Box>(),
      headers = new Map<string, string[]>();
    const edges = [...this.#edges.values()],
      pairs: [string, string][] = edges.map((e) => [e.from, e.to]);
    for (const n of nodes.values()) {
      const k = blockOf(n),
        b = blocks.get(k) ?? { keys: [], x: 0, y: 0, width: 0, height: 0 };
      b.keys.push(n.id);
      blocks.set(k, b);
      const lines = wrap(n.label, 16),
        factor = n.kind === "decision" ? 2 : n.kind === "concept" ? 1.45 : 1;
      boxes.set(n.id, {
        x: 0,
        y: 0,
        width: Math.ceil(Math.max(146, Math.max(...lines.map((l) => l.length)) * 10 + 30) * factor),
        height: Math.ceil(Math.max(62, (lines.length * 23 + 20) * factor)),
      });
    }
    for (const [k, b] of blocks) {
      const group = k.startsWith("g:");
      const title = group ? wrap(this.#groups.get(k.slice(2))!, 22) : [];
      headers.set(k, title);
      const dims = pack(layers(b.keys, pairs), boxes, 63, 28);
      b.width = Math.max(dims.width, ...title.map((s) => s.length * 9)) + (group ? 40 : 0);
      b.height = dims.height + (group ? 50 + title.length * 18 : 0);
    }
    pack(
      layers(
        [...blocks.keys()],
        edges.map((e) => [blockOf(nodes.get(e.from)!), blockOf(nodes.get(e.to)!)]),
      ),
      blocks,
      77,
      52,
    );
    const make = (type: ElementType, id: string, box: Box, extra: Partial<SceneElement> = {}) => {
      const el: SceneElement = {
        x: box.x,
        y: box.y,
        width: box.width,
        height: box.height,
        id,
        type,
        angle: 0,
        strokeColor: ink,
        backgroundColor: "transparent",
        fillStyle: "solid",
        strokeWidth: 2,
        strokeStyle: "solid",
        roughness: 1,
        opacity: 100,
        groupIds: [],
        frameId: null,
        index: "",
        roundness: null,
        seed: hash(id),
        version: 1,
        versionNonce: 1,
        isDeleted: false,
        boundElements: [],
        updated: 0,
        link: null,
        locked: false,
        ...extra,
      };
      scene.elements.push(el);
      return el;
    };
    const text = (
      id: string,
      box: Box,
      lines: string[],
      size: number,
      extra: Partial<SceneElement>,
    ) =>
      make("text", id, box, {
        text: lines.join("\n"),
        originalText: lines.join(" "),
        fontSize: size,
        fontFamily: 2,
        textAlign: "left",
        verticalAlign: "top",
        lineHeight: 1.25,
        containerId: null,
        autoResize: false,
        roughness: 0,
        ...extra,
      });
    const obstacles: Box[] = [];
    for (const [k, b] of blocks) {
      const group = k.startsWith("g:"),
        title = headers.get(k)!;
      if (group) {
        make("rectangle", k, b, {
          strokeColor: dark ? "#779689" : "#82988b",
          strokeWidth: 1,
          strokeStyle: "dashed",
          backgroundColor: dark ? "#1b2c2c" : "#f3f5ec",
          groupIds: [k],
          roundness: { type: 3 },
        });
        const box = {
          x: b.x + 16,
          y: b.y + 11,
          width: b.width - 32,
          height: title.length * 18,
        };
        text(`caption:${k}`, box, title, 14, {
          groupIds: [k],
          strokeColor: dark ? "#bbd0c2" : "#486154",
        });
        obstacles.push(box);
      }
      for (const id of b.keys) {
        const rect = boxes.get(id)!;
        rect.x += b.x + (group ? 20 : 0);
        rect.y += b.y + (group ? 30 + title.length * 18 : 0);
        obstacles.push(rect);
      }
    }
    const arrows = new Map<string, string[]>();
    edges.forEach((e, i) => {
      const a = boxes.get(e.from)!,
        b = boxes.get(e.to)!,
        path = route(a, b, obstacles, i),
        [x, y] = path[0]!;
      const id = `edge:${e.from}:${e.to}`;
      const binding = (n: string, side: number, gap: number): Binding => ({
        elementId: `n:${n}`,
        focus: 0,
        gap,
        fixedPoint: [side, 0.5],
      });
      const ext = bounds(path.map(([x, y]) => ({ x, y, width: 0, height: 0 })));
      make(
        "arrow",
        id,
        { x, y, width: ext.width, height: ext.height },
        {
          points: path.map(([px, py]) => [px - x, py - y]),
          roughness: 0,
          strokeColor: dark ? "#9db5a8" : "#58756c",
          startBinding: binding(e.from, 1, 2),
          endBinding: binding(e.to, 0, 3),
          startArrowhead: null,
          endArrowhead: "arrow",
          lastCommittedPoint: null,
          elbowed: false,
        },
      );
      for (const n of [e.from, e.to]) {
        const list = arrows.get(n) ?? [];
        list.push(id);
        arrows.set(n, list);
      }
      if (e.label) {
        const lines = wrap(e.label, 14),
          width = Math.max(...lines.map((s) => s.length)) * 8 + 6,
          height = lines.length * 16.25;
        const segments = path
          .slice(1)
          .map((p, j): [Point, Point] => [p, path[j]!])
          .sort(
            ([p, q], [r, s]) =>
              Math.hypot(r[0] - s[0], r[1] - s[1]) - Math.hypot(p[0] - q[0], p[1] - q[1]),
          );
        const candidates = segments.flatMap(([p, q]) =>
          [0.5, 0.25, 0.75].flatMap((t) => {
            const x = p[0] + (q[0] - p[0]) * t,
              y = p[1] + (q[1] - p[1]) * t;
            return [
              { x: x - width / 2, y: y - height - 4, width, height },
              { x: x - width / 2, y: y + 4, width, height },
              { x: x + 5, y: y - height / 2, width, height },
              { x: x - width - 5, y: y - height / 2, width, height },
            ];
          }),
        );
        const place = candidates.find((c) => !obstacles.some((o) => intersects(c, o))) ?? {
          x: Math.min(a.x, b.x),
          y: Math.min(...obstacles.map((o) => o.y)) - height - 6,
          width,
          height,
        };
        obstacles.push(place);
        text(`caption:${id}`, place, lines, 13, { textAlign: "center" });
      }
    });
    for (const n of nodes.values()) {
      const box = boxes.get(n.id)!,
        k = `n:${n.id}`,
        tid = `label:${n.id}`,
        lines = wrap(n.label, 16),
        h = lines.length * 22.5;
      const groupIds = n.group ? [blockOf(n)] : [],
        [type, stroke, fill] = styles[n.kind];
      make(type, k, box, {
        groupIds,
        strokeColor: dark ? "#b4d4c5" : stroke,
        backgroundColor: dark ? darkFill[n.kind] : fill,
        roundness: type === "rectangle" ? { type: 3 } : null,
        boundElements: [
          { id: tid, type: "text" },
          ...(arrows.get(n.id) ?? []).map((id) => ({
            id,
            type: "arrow" as const,
          })),
        ],
      });
      const width = (box.width - 16) * (type === "diamond" ? 0.5 : type === "ellipse" ? 0.71 : 1);
      text(
        tid,
        {
          x: box.x + (box.width - width) / 2,
          y: box.y + (box.height - h) / 2,
          width,
          height: h,
        },
        lines,
        18,
        {
          groupIds,
          textAlign: "center",
          verticalAlign: "middle",
          containerId: k,
          originalText: n.label,
        },
      );
    }
    scene.elements.forEach((el, i) => {
      el.index = index(i);
      const signature = JSON.stringify(el),
        old = this.#versions.get(el.id);
      const rev =
        old?.signature === signature
          ? old
          : {
              signature,
              version: (old?.version ?? 0) + 1,
              updated: Date.now(),
            };
      this.#versions.set(el.id, rev);
      el.version = rev.version;
      el.updated = rev.updated;
      el.versionNonce = hash(signature);
    });
    return scene;
  }
}
