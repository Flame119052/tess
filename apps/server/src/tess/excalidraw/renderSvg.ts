import type { Scene, SceneElement } from "./ExcalidrawSceneEngine.ts";

const xml = (s: string) =>
  s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
function element(e: SceneElement) {
  const { x, y, width: w, height: h } = e;
  const attrs = `data-id="${xml(e.id)}" stroke="${e.strokeColor}" stroke-width="${e.strokeWidth}" stroke-linejoin="round" fill="${e.backgroundColor}"${e.strokeStyle === "dashed" ? ' stroke-dasharray="6 5"' : ""}`;
  if (e.type === "text") {
    const center = e.textAlign === "center",
      tx = center ? x + w / 2 : x,
      size = e.fontSize!;
    return `<text data-id="${xml(e.id)}" fill="${e.strokeColor}" font-size="${size}" font-weight="${e.containerId ? 600 : 500}" font-family="Helvetica Neue, Helvetica, sans-serif" text-anchor="${center ? "middle" : "start"}">${e
      .text!.split("\n")
      .map((l, i) => `<tspan x="${tx}" y="${y + size * (1 + i * e.lineHeight!)}">${xml(l)}</tspan>`)
      .join("")}</text>`;
  }
  if (e.type === "arrow") {
    const points = e.points!.map(([dx, dy]) => [x + dx, y + dy]);
    return `<polyline ${attrs} fill-opacity="0" points="${points.map((p) => p.join(",")).join(" ")}" marker-end="url(#tip)"/>`;
  }
  if (e.type === "ellipse")
    return `<ellipse ${attrs} cx="${x + w / 2}" cy="${y + h / 2}" rx="${w / 2}" ry="${h / 2}"/>`;
  if (e.type === "diamond")
    return `<path ${attrs} d="M${x + w / 2} ${y}l${w / 2} ${h / 2}-${w / 2} ${h / 2}-${w / 2}-${h / 2}Z"/>`;
  // Slightly bowed sides keep an ink-on-paper outline without random layout jitter.
  return `<path ${attrs} d="M${x + 9} ${y}Q${x + w * 0.48} ${y - 1} ${x + w - 9} ${y}Q${x + w} ${y} ${x + w} ${y + 9}L${x + w} ${y + h - 9}Q${x + w} ${y + h} ${x + w - 9} ${y + h}Q${x + w * 0.55} ${y + h + 1} ${x + 9} ${y + h}Q${x} ${y + h} ${x} ${y + h - 9}L${x} ${y + 9}Q${x} ${y} ${x + 9} ${y}Z"/>`;
}
export function renderSvg(scene: Scene) {
  const boxes = scene.elements.flatMap((e) =>
    e.points
      ? e.points.map(([dx, dy]) => ({
          x: e.x + dx,
          y: e.y + dy,
          width: 0,
          height: 0,
        }))
      : [e],
  );
  const x = Math.min(0, ...boxes.map((b) => b.x)) - 28,
    y = Math.min(0, ...boxes.map((b) => b.y)) - 28;
  const w = Math.max(260, ...boxes.map((b) => b.x + b.width)) - x + 28,
    h = Math.max(100, ...boxes.map((b) => b.y + b.height)) - y + 28;
  const arrow = scene.appState.theme === "dark" ? "#9db5a8" : "#58756c";
  return `<svg xmlns="http://www.w3.org/2000/svg" role="img" aria-label="${xml(scene.appState.name)}" width="${w}" height="${h}" viewBox="${x} ${y} ${w} ${h}"><title>${xml(scene.appState.name)}</title><defs><marker id="tip" markerWidth="9" markerHeight="9" refX="7" refY="4" orient="auto" markerUnits="userSpaceOnUse"><path d="M0 0L8 4L0 8L2 4Z" fill="${arrow}"/></marker></defs><rect x="${x}" y="${y}" width="${w}" height="${h}" fill="${scene.appState.viewBackgroundColor}"/>${scene.elements.map(element).join("")}</svg>`;
}
