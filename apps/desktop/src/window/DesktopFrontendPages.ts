import { getLocale, msg } from "gt-i18n";

import type { CustomFrontendBadge, CustomFrontendSource } from "../app/DesktopCustomFrontend.ts";
import { m } from "../i18n/messages.ts";

export const PICKER_ORIGIN = "https://frontend-picker.invalid";
export const GUIDE = "https://t3.codes/docs/custom-frontends";
export const TERMS = "https://t3.codes/terms-of-service#liability";

const escapeHtml = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (char) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char] ?? char,
  );

const styles = `
:root {
  color-scheme: light dark;
  font: 13px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
  --mono: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  --text: light-dark(#18181b, #f5f5f5);
  --muted: light-dark(#62626b, #a3a3a3);
  --border: light-dark(#d4d4d8, #393939);
  --accent: light-dark(oklch(0.488 0.217 264), oklch(0.571 0.21 264));
  --warning: light-dark(#92400e, #fbbf24);
}
* { box-sizing: border-box; }
body, h1, p { margin: 0; }
body { color: var(--text); background: light-dark(#fdfdfd, #101010); }
h1 { font-size: 18px; font-weight: 600; }
input, button {
  height: 34px; border: 1px solid var(--border); border-radius: 8px;
  background: light-dark(white, #1c1c1c); color: inherit; font: inherit;
  box-shadow: 0 1px 2px #0000000a;
}
button { display: flex; align-items: center; justify-content: center; gap: 8px; padding: 0 12px; font-weight: 500; cursor: pointer; white-space: nowrap; }
button:hover { background: light-dark(#f4f4f5, #292929); }
.primary { background: var(--accent); color: white; border-color: transparent; box-shadow: inset 0 1px #ffffff29, 0 1px 2px #0001; }
.primary:hover { background: color-mix(in srgb, var(--accent) 90%, white); }
button:active { box-shadow: inset 0 1px 3px #0002; }
a { color: inherit; text-underline-offset: 3px; }
a:focus-visible, button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
`;

export function pickerHtml(source: string, error?: string) {
  return `<!doctype html><html lang="${escapeHtml(getLocale())}"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; form-action ${PICKER_ORIGIN}">
<title>${escapeHtml(m(msg("Custom frontend")))}</title>
<style>
${styles}
form:not([hidden]) { display: grid; gap: 20px; padding: 22px 24px; }
header p { margin-top: 3px; color: var(--muted); }
.field, .source, footer, .actions, footer a { display: flex; align-items: center; gap: 8px; }
.field { justify-content: space-between; margin-bottom: 7px; }
label, strong { font-weight: 600; }
code { color: var(--muted); font: 12px var(--mono); white-space: nowrap; }
svg { width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-width: 1.75; stroke-linecap: round; stroke-linejoin: round; }
input { flex: 1; min-width: 0; padding: 0 10px; font-family: var(--mono); }
.error { margin-top: 6px; color: light-dark(#b91c1c, #fca5a5); }
input[aria-invalid="true"] { --accent: light-dark(#dc2626, #f87171); border-color: var(--accent); }
input::placeholder { color: var(--muted); }
input:focus { outline: none; border-color: var(--accent); box-shadow: inset 0 0 0 2px color-mix(in srgb, var(--accent) 18%, transparent); }
button svg, footer a { color: var(--muted); }
aside {
  display: grid; grid-template-columns: auto 1fr; gap: 10px; padding: 12px 14px;
  border: 1px solid #f59e0b45; border-radius: 12px;
  background: light-dark(#f59e0b0f, #f59e0b17); color: var(--warning);
}
aside svg { margin-top: 1px; }
aside p { margin-top: 4px; color: light-dark(#75451a, #e6bf80); }
aside a { white-space: nowrap; }
footer { flex-wrap: wrap; justify-content: end; row-gap: 14px; }
footer a { gap: 6px; margin-right: auto; text-decoration: none; }
footer a:hover { color: var(--text); text-decoration: underline; }
</style></head><body>
<form action="${PICKER_ORIGIN}/use">
<header>
<h1>${escapeHtml(m(msg("Custom frontend")))}</h1>
<p>${escapeHtml(m(msg("Tess will load this frontend at startup. Switch back anytime from View.")))}</p>
</header>
<div>
<div class="field">
<label for="source">${escapeHtml(m(msg("Development server URL or build folder")))}</label>
<code>vp run dev:web</code>
</div>
<div class="source">
<input id="source" name="source" aria-invalid="${!!error}" ${error ? 'aria-describedby="error"' : ""} required autofocus autocomplete="off" spellcheck="false" placeholder="http://127.0.0.1:5733" value="${escapeHtml(source)}">
<button type="submit" form="browse">
<svg aria-hidden="true" viewBox="0 0 24 24"><path d="M3 8V5a2 2 0 0 1 2-2h5l3 3h6a2 2 0 0 1 2 2v2M3 8v11m0 0 3-9h17l-3 9a2 2 0 0 1-2 1H5a2 2 0 0 1-2-1Z"/></svg>
${escapeHtml(m(msg("Browse…")))}
</button>
</div>
${error ? `<p class="error" id="error" role="alert">${escapeHtml(error)}</p>` : ""}
</div>
<aside>
<svg aria-hidden="true" viewBox="0 0 24 24"><path d="M10.3 4a2 2 0 0 1 3.4 0l8 14a2 2 0 0 1-1.7 3H4a2 2 0 0 1-1.7-3Z M12 9v4 M12 17h.01"/></svg>
<div>
<strong>${escapeHtml(m(msg("Only use code you trust.")))}</strong>
<p>${escapeHtml(m(msg("This frontend and future edits can access your connected environments and run commands with your permissions.")))}</p>
<p>${escapeHtml(m(msg("Use at your own risk. T3 Tools’ liability is limited.")))} <a href="${TERMS}">${escapeHtml(m(msg("Terms of Service")))}</a></p>
</div>
</aside>
<footer>
<a href="${GUIDE}">
<svg aria-hidden="true" viewBox="0 0 24 24"><path d="M12 6Q8 3 2 5v14q6-2 10 1 4-3 10-1V5q-6-2-10 1v14"/></svg>
${escapeHtml(m(msg("Custom frontend guide")))}
</a>
<div class="actions">
<button type="submit" form="cancel">${escapeHtml(m(msg("Cancel")))}</button>
<button class="primary" type="submit">${escapeHtml(m(msg("Trust and Use")))}</button>
</div>
</footer></form>
<form hidden id="browse" action="${PICKER_ORIGIN}/browse"></form>
<form hidden id="cancel" action="${PICKER_ORIGIN}/cancel"></form></body></html>`;
}

export const CUSTOM_FRONTEND_BADGE_ID = "tess-custom-frontend-badge";

const badgeStyles = `
#${CUSTOM_FRONTEND_BADGE_ID} {
  color-scheme: light dark;
  --text: light-dark(#18181b, #f5f5f5);
  --muted: light-dark(#62626b, #a3a3a3);
  --border: light-dark(#d4d4d8, #393939);
  --accent: light-dark(oklch(0.488 0.217 264), oklch(0.571 0.21 264));
  position: fixed; top: 10px; right: 12px; z-index: 2147483647;
  display: flex; align-items: center; gap: 8px;
  padding: 4px 4px 4px 11px; border: 1px solid var(--border); border-radius: 999px;
  background: light-dark(#ffffffeb, #1c1c1ceb); color: var(--muted);
  box-shadow: 0 1px 6px #00000014;
  font: 12px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
  pointer-events: none;
}
#${CUSTOM_FRONTEND_BADGE_ID} span { white-space: nowrap; }
#${CUSTOM_FRONTEND_BADGE_ID} button {
  pointer-events: auto; height: 24px; padding: 0 9px; border-radius: 999px;
  border: 1px solid var(--border); background: light-dark(#f4f4f5, #292929); color: var(--text);
  font: inherit; font-weight: 500; cursor: pointer; white-space: nowrap;
}
#${CUSTOM_FRONTEND_BADGE_ID} button:hover { background: light-dark(#e4e4e7, #3f3f46); }
#${CUSTOM_FRONTEND_BADGE_ID} button:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
`;

/**
 * Calm pill the desktop protocol adds to custom-frontend documents. It is static HTML owned by
 * the main process, so it stays visible and clickable even when the custom UI renders blank.
 */
export function customFrontendBadgeHtml(badge: CustomFrontendBadge): string {
  const title = [badge.title, badge.commitSha].filter((part) => part).join(" · ");
  const detail = [badge.label, badge.commitSha?.slice(0, 7)].filter((part) => part).join(" · ");
  return `<style>${badgeStyles}</style><div id="${CUSTOM_FRONTEND_BADGE_ID}"${title ? ` title="${escapeHtml(title)}"` : ""}><span>${escapeHtml(`${m(msg("Dev frontend"))} · ${detail}`)}</span><button type="button" onclick="window.desktopBridge&#38;&#38;window.desktopBridge.restoreBundledFrontend()">${escapeHtml(m(msg("Back to nightly")))}</button></div>`;
}

export function injectCustomFrontendBadge(html: string, badge: CustomFrontendBadge): string {
  if (html.includes(`id="${CUSTOM_FRONTEND_BADGE_ID}"`)) return html;
  const snippet = customFrontendBadgeHtml(badge);
  return /<\/body\s*>/i.test(html)
    ? html.replace(/<\/body\s*>/i, `${snippet}</body>`)
    : `${html}${snippet}`;
}

/** Shown instead of a blank window, so a stopped dev server or missing build always has a way out. */
export function unavailableHtml(source: CustomFrontendSource) {
  const location = "targetOrigin" in source ? source.targetOrigin.origin : source.assetDirectory;
  const title = escapeHtml(m(msg("Custom frontend unavailable")));
  const detail =
    "targetOrigin" in source
      ? m(msg("Check the dev server, then try again."))
      : m(msg("Build the web app into this folder. The window reloads when index.html appears."));
  return `<!doctype html>
<html lang="${escapeHtml(getLocale())}"><head><meta charset="utf-8"><title>${title}</title>
<style>
${styles}
body { min-height: 100vh; display: grid; place-items: center; }
main { width: min(100%, 480px); padding: 24px; }
p { margin: 6px 0 16px; color: var(--muted); font-size: 14px; }
code {
  display: block; padding: 10px 12px; border-radius: 8px; overflow-wrap: anywhere;
  font: 12px/1.5 var(--mono); color: var(--muted); background: light-dark(#f4f4f5, #1c1c1c);
}
.actions { display: flex; gap: 8px; margin-top: 20px; flex-wrap: wrap; }
button { white-space: normal; height: auto; min-height: 34px; padding-block: 6px; }
</style></head>
<body><main>
<h1>${title}</h1>
<p>${escapeHtml(detail)}</p>
<code>${escapeHtml(location)}</code>
<div class="actions">
<button class="primary" onclick="location.reload()">${escapeHtml(m(msg("Try again")))}</button>
<button onclick="window.desktopBridge.restoreBundledFrontend()">${escapeHtml(m(msg("Use bundled frontend")))}</button>
</div>
</main></body></html>`;
}
