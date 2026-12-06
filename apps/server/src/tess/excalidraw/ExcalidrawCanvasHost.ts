// @effect-diagnostics nodeBuiltinImport:skip-file -- promise-based CDP host process glue; no Effect runtime is available in this plain async class.
import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeTimersPromises from "node:timers/promises";
import type { TessBrowserManager } from "../browser/TessBrowserManager.ts";
import type { Scene } from "./ExcalidrawSceneEngine.ts";
import { renderSvg } from "./renderSvg.ts";

export type TargetMode = "local" | "online" | "auto";
const online = "https://excalidraw.com";
// The hosted app does not promise a global API. Restrict the React fallback to
// the editor canvas's owners, and require both write and read-back methods.
const discover = `(()=>{
  if(location.origin!==${JSON.stringify(online)})return false;
  const test=api=>api&&typeof api.updateScene==="function"&&typeof api.getSceneElements==="function";
  let api=window.excalidrawAPI;
  const canvas=document.querySelector(".excalidraw canvas");
  const key=canvas&&Object.keys(canvas).find(k=>k.startsWith("__reactFiber$"));
  for(let f=key&&canvas[key];f&&!test(api);f=f.return){
    for(const candidate of [f.stateNode,f.memoizedProps?.app,f.memoizedProps?.excalidrawAPI]){
      if(test(candidate)){api=candidate;break}
    }
  }
  if(!test(api))return false;
  if(api.getSceneElements().length)throw Error("Not replacing an existing hosted drawing");
  window.__tessBoardApi=api;return true;
})()`;
function state(scene: Scene, revision: number) {
  return {
    title: scene.appState.name,
    theme: scene.appState.theme,
    svg: renderSvg(scene),
    nodes: scene.elements.filter((e) => e.id.startsWith("n:")).length,
    links: scene.elements.filter((e) => e.type === "arrow").length,
    revision,
  };
}
export class ExcalidrawCanvasHost {
  #browser: TessBrowserManager;
  #server: NodeHttp.Server | undefined;
  #local: string | undefined;
  #remote: string | undefined;
  #url: string | undefined;
  #state: ReturnType<typeof state> | undefined;
  #mode: TargetMode = "local";
  fallbackReason?: string | undefined;
  constructor(browser: TessBrowserManager) {
    this.#browser = browser;
  }
  get target() {
    return this.#remote ? "online" : "local";
  }
  get localUrl() {
    return this.#url;
  }
  get localTab() {
    return this.#local;
  }
  async start(scene: Scene, mode: TargetMode) {
    await this.close();
    await this.#browser.start();
    this.#state = state(scene, 1);
    this.#mode = mode;
    this.fallbackReason = undefined;
    const html = await NodeFSP.readFile(new URL("./excalidraw-live.html", import.meta.url));
    const base = `/${NodeCrypto.randomUUID()}/`;
    const server = NodeHttp.createServer((req, res) => {
      if (
        req.method !== "GET" ||
        req.headers.host !== new URL(this.#url!).host ||
        ![base, base + "state"].includes(req.url ?? "")
      ) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, {
        "Content-Type": req.url === base ? "text/html; charset=utf-8" : "application/json",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy":
          "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src blob:; frame-ancestors 'none'; base-uri 'none'",
      });
      res.end(req.url === base ? html : JSON.stringify(this.#state));
    });
    this.#server = server;
    try {
      server.listen(0, "127.0.0.1");
      await NodeEvents.EventEmitter.once(server, "listening");
      this.#url = `http://127.0.0.1:${(server.address() as NodeNet.AddressInfo).port}${base}`;
      this.#local = await this.#browser.newTab(this.#url);
      await this.#localEval(`window.tessRender(${JSON.stringify(this.#state)})`);
      // Board startup is not an edit: finish the first paint here so the first spoken
      // change is measured and spoken as steady-state work, not as browser warmup.
      await this.#localEval(
        "new Promise((resolve)=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))",
      );
      if (mode !== "local") {
        try {
          this.#remote = await this.#browser.newTab(online, {
            privateContext: true,
          });
          const end = performance.now() + 10000;
          while (!(await this.#browser.evaluateInTab(this.#remote, discover))) {
            if (performance.now() >= end) throw new Error("Hosted Excalidraw API not available");
            await NodeTimersPromises.setTimeout(120);
          }
          await this.#sendRemote(scene);
        } catch (e) {
          if (mode === "online") throw e;
          await this.#fallBack(e);
        }
      }
      return {
        target: this.target,
        localUrl: this.localUrl,
        fallbackReason: this.fallbackReason,
      };
    } catch (e) {
      await this.close();
      throw e;
    }
  }
  async #fallBack(e: unknown) {
    this.fallbackReason = e instanceof Error ? e.message : String(e);
    if (this.#remote) await this.#browser.closeTab(this.#remote).catch(() => {});
    this.#remote = undefined;
    if (this.#local) await this.#browser.switchTab(this.#local);
  }
  #localEval<T>(expression: string) {
    if (!this.#local) throw new Error("Start a board first");
    return this.#browser.evaluateInTab<T>(
      this.#local,
      `(()=>{if(location.href!==${JSON.stringify(this.#url)})throw Error("Board tab navigated away");return (${expression})})()`,
    );
  }
  async #sendRemote(scene: Scene) {
    const ok = await this.#browser.evaluateInTab(
      this.#remote!,
      `(()=>{
      if(location.origin!==${JSON.stringify(online)})throw Error("Hosted tab navigated away");
      const api=window.__tessBoardApi, s=${JSON.stringify(scene)};
      api.updateScene({elements:s.elements,appState:{name:s.appState.name,viewBackgroundColor:s.appState.viewBackgroundColor,theme:s.appState.theme}});
      api.scrollToContent?.(s.elements,{fitToContent:true,animate:false});
      const actual=api.getSceneElements();
      return actual.length===s.elements.length&&actual.every((e,i)=>e.id===s.elements[i].id&&e.versionNonce===s.elements[i].versionNonce);
    })()`,
    );
    if (!ok) throw new Error("Hosted editor did not acknowledge scene revision");
  }
  async publish(scene: Scene) {
    const s = state(scene, (this.#state?.revision ?? 0) + 1);
    if (this.#remote)
      try {
        await this.#sendRemote(scene);
      } catch (e) {
        if (this.#mode === "online") throw e;
        await this.#fallBack(e);
      }
    if ((await this.#localEval(`window.tessRender(${JSON.stringify(s)})`)) !== s.revision)
      throw new Error("Local scene not acknowledged");
    this.#state = s;
    return {
      target: this.target,
      revision: s.revision,
      nodes: s.nodes,
      links: s.links,
      fallbackReason: this.fallbackReason,
    };
  }
  async png(svg: string) {
    const data = await this.#localEval<string>(`(async()=>{
      const url=URL.createObjectURL(new Blob([${JSON.stringify(svg)}],{type:"image/svg+xml"}));
      try{const img=new Image();img.src=url;await img.decode();
        const factor=Math.min(2,4096/Math.max(img.width,img.height));
        const c=document.createElement("canvas");c.width=Math.ceil(img.width*factor);c.height=Math.ceil(img.height*factor);
        c.getContext("2d").drawImage(img,0,0,c.width,c.height);return c.toDataURL("image/png").split(",")[1];
      }finally{URL.revokeObjectURL(url)}
    })()`);
    return Buffer.from(data, "base64");
  }
  async close() {
    try {
      for (const id of [this.#remote, this.#local])
        if (id) await this.#browser.closeTab(id).catch(() => {});
    } finally {
      this.#remote = this.#local = this.#url = undefined;
      const s = this.#server;
      this.#server = undefined;
      if (s?.listening)
        await new Promise<void>((resolve, reject) => {
          s.close((e) => (e ? reject(e) : resolve()));
          s.closeAllConnections();
        });
    }
  }
}
