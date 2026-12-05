// @effect-diagnostics nodeBuiltinImport:skip-file -- promise-based drawing skill shell; file and path access happen inside plain async export helpers.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { ExcalidrawCanvasHost, type TargetMode } from "./ExcalidrawCanvasHost.ts";
import {
  ExcalidrawSceneEngine,
  type Board,
  type Connection,
  type DiagramNode,
  type Group,
} from "./ExcalidrawSceneEngine.ts";
import { renderSvg } from "./renderSvg.ts";
import type { TessBrowserManager } from "../browser/TessBrowserManager.ts";

export class ExcalidrawSkill {
  readonly host: ExcalidrawCanvasHost;
  #engine = new ExcalidrawSceneEngine();
  #exports: string;
  #ready = false;
  #tail: Promise<unknown> = Promise.resolve();
  constructor(browser: TessBrowserManager, exportDirectory: string) {
    this.host = new ExcalidrawCanvasHost(browser);
    this.#exports = exportDirectory;
  }
  #queue<T>(fn: () => Promise<T>) {
    const next = this.#tail.then(fn, fn);
    this.#tail = next.catch(() => {});
    return next;
  }
  startBoard({ target = "local", ...board }: Board & { target?: TargetMode }) {
    return this.#queue(async () => {
      const engine = new ExcalidrawSceneEngine();
      engine.startBoard(board);
      this.#ready = false;
      const result = await this.host.start(engine.regroupAndLayout(), target);
      this.#engine = engine;
      this.#ready = true;
      return result;
    });
  }
  #change(edit: (e: ExcalidrawSceneEngine) => void) {
    return this.#queue(async () => {
      if (!this.#ready) throw new Error("Start a board first");
      const next = this.#engine.fork();
      edit(next);
      const result = await this.host.publish(next.regroupAndLayout());
      this.#engine = next;
      return result;
    });
  }
  addNode(n: DiagramNode) {
    return this.#change((e) => e.addNode(n));
  }
  updateNode(n: Parameters<ExcalidrawSceneEngine["updateNode"]>[0]) {
    return this.#change((e) => e.updateNode(n));
  }
  removeNode(n: { id: string }) {
    return this.#change((e) => e.removeNode(n));
  }
  connect(edge: Connection) {
    return this.#change((e) => e.connect(edge));
  }
  groupNodes(g: Group) {
    return this.#change((e) => e.groupNodes(g));
  }
  regroupAndLayout() {
    return this.#change(() => {});
  }
  scene() {
    return this.#engine.regroupAndLayout();
  }
  export() {
    return this.#queue(async () => {
      if (!this.#ready) throw new Error("Start a board first");
      const scene = this.scene(),
        svg = renderSvg(scene),
        png = await this.host.png(svg);
      await NodeFSP.mkdir(this.#exports, { recursive: true, mode: 0o700 });
      const dir = await NodeFSP.mkdtemp(NodePath.join(this.#exports, "board-"));
      const paths = {
        scene: NodePath.join(dir, "drawing.excalidraw"),
        svg: NodePath.join(dir, "drawing.svg"),
        png: NodePath.join(dir, "drawing.png"),
      };
      await Promise.all([
        NodeFSP.writeFile(paths.scene, JSON.stringify(scene, null, 2)),
        NodeFSP.writeFile(paths.svg, svg),
        NodeFSP.writeFile(paths.png, png),
      ]);
      return paths;
    });
  }
  close() {
    return this.#queue(async () => {
      this.#ready = false;
      await this.host.close();
    });
  }
}
