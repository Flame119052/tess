const STORAGE_KEYS = ["browserId", "token", "relayPort"];
const controlledSessions = new Map();
const tabOwners = new Map();
const sharedTabGrants = new Map();
const shareAcks = new Map();
let socket = null;
let challengeNonce = null;
let handshake = null;
let reconnectTimer = null;
let keepAliveTimer = null;
let connectionState = {
  connected: false,
  browserId: null,
  relayPort: null,
  lastError: null,
};

const browserName = () => {
  const agent = navigator.userAgent;
  if (agent.includes("Edg/")) return "Edge";
  if (agent.includes("OPR/")) return "Opera";
  if (agent.includes("Brave/")) return "Brave";
  return "Chrome";
};

const stored = () => chrome.storage.local.get(STORAGE_KEYS);

const setBadge = async () => {
  const active = controlledSessions.size > 0;
  await chrome.action.setBadgeBackgroundColor({ color: active ? "#7c3aed" : "#666666" });
  await chrome.action.setBadgeText({ text: active ? "TESS" : "" });
};

const sessionRecord = (sessionId) => {
  if (!controlledSessions.has(sessionId)) {
    controlledSessions.set(sessionId, {
      ownedTabs: new Set(),
      sharedTabs: new Set(),
      handoff: false,
      allowedOrigins: [],
    });
  }
  return controlledSessions.get(sessionId);
};

const rememberTab = (sessionId, tabId, shared) => {
  const record = sessionRecord(sessionId);
  if (shared) record.sharedTabs.add(tabId);
  else record.ownedTabs.add(tabId);
  tabOwners.set(tabId, { sessionId, shared });
  void setBadge();
};

const forgetTab = (tabId) => {
  const owner = tabOwners.get(tabId);
  if (!owner) return;
  tabOwners.delete(tabId);
  const record = controlledSessions.get(owner.sessionId);
  if (record) {
    record.ownedTabs.delete(tabId);
    record.sharedTabs.delete(tabId);
    if (record.ownedTabs.size === 0 && record.sharedTabs.size === 0) {
      controlledSessions.delete(owner.sessionId);
    }
  }
  void setBadge();
};

chrome.tabs.onRemoved.addListener((tabId) => forgetTab(tabId));
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status !== "complete") return;
  const owner = tabOwners.get(tabId);
  if (!owner) return;
  const record = controlledSessions.get(owner.sessionId);
  if (!record || record.handoff === true) return;
  if (!originAllowed(tab.url || "", record.allowedOrigins)) {
    void hideControlOverlay(tabId);
    return;
  }
  void showControlOverlay(tabId, owner.sessionId);
});

const hex = (buffer) =>
  Array.from(new Uint8Array(buffer), (byte) => byte.toString(16).padStart(2, "0")).join("");

const isPrivateHost = (host) => {
  const value = String(host || "")
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  if (value === "localhost" || value.endsWith(".localhost")) return true;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(value)) {
    const [a = -1, b = -1] = value.split(".").map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      a >= 224
    );
  }
  return (
    value === "::" ||
    value === "::1" ||
    value.startsWith("fc") ||
    value.startsWith("fd") ||
    value.startsWith("fe80")
  );
};

const originAllowed = (rawUrl, patterns) => {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  let exactPrivate = false;
  const matched = (Array.isArray(patterns) ? patterns : []).some((raw) => {
    let pattern = String(raw || "")
      .trim()
      .toLowerCase();
    if (!pattern) return false;
    let scheme = null;
    const schemeMatch = pattern.match(/^(https?):\/\//);
    if (schemeMatch) {
      scheme = schemeMatch[1];
      pattern = pattern.slice(schemeMatch[0].length);
    }
    const wildcard = pattern.startsWith("*.");
    if (wildcard) pattern = pattern.slice(2);
    const ruleProtocol = scheme || (url.protocol === "https:" ? "https" : "http");
    try {
      const rule = new URL(`${ruleProtocol}://${pattern}`);
      const ruleHost = rule.hostname.toLowerCase().replace(/\.$/, "");
      const rulePort = rule.port || (rule.protocol === "https:" ? "443" : "80");
      if (rule.protocol !== url.protocol || rulePort !== port) return false;
      const hostMatches = wildcard
        ? host === ruleHost || host.endsWith(`.${ruleHost}`)
        : host === ruleHost;
      if (hostMatches && !wildcard) exactPrivate = true;
      return hostMatches;
    } catch {
      return false;
    }
  });
  return matched && (!isPrivateHost(host) || exactPrivate);
};

const assertAllowedUrl = (url, patterns) => {
  if (!originAllowed(url, patterns)) {
    throw new Error(`The page ${url} is outside the sites Tess is allowed to use.`);
  }
};

const hmacProof = async (token, nonce) => {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(token),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(nonce)));
};

const updateState = async (patch) => {
  connectionState = { ...connectionState, ...patch };
  try {
    await chrome.runtime.sendMessage({ type: "bridgeState", state: publicState() });
  } catch {}
};

const publicState = () => ({
  ...connectionState,
  activeSessions: controlledSessions.size,
  controlledTabs: tabOwners.size,
  sharedTabs: sharedTabGrants.size,
});

const stopKeepAlive = () => {
  if (keepAliveTimer !== null) {
    clearInterval(keepAliveTimer);
    keepAliveTimer = null;
  }
};

const startKeepAlive = () => {
  stopKeepAlive();
  keepAliveTimer = setInterval(() => {
    if (socket === null || socket.readyState !== WebSocket.OPEN) {
      stopKeepAlive();
      return;
    }
    try {
      socket.send(JSON.stringify({ type: "keepalive" }));
    } catch {
      stopKeepAlive();
    }
  }, 20_000);
};

const closeSocket = () => {
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  stopKeepAlive();
  if (socket !== null) {
    const current = socket;
    socket = null;
    try {
      current.close();
    } catch {}
  }
  challengeNonce = null;
};

const waitForHandshake = () =>
  new Promise((resolve, reject) => {
    handshake = { resolve, reject };
  });

const openSocket = (relayPort) =>
  new Promise((resolve, reject) => {
    closeSocket();
    const ws = new WebSocket(`ws://127.0.0.1:${relayPort}`);
    socket = ws;
    const timer = setTimeout(() => reject(new Error("The local Tess relay did not answer.")), 5000);
    ws.onopen = () => {
      clearTimeout(timer);
      startKeepAlive();
      resolve(ws);
    };
    ws.onerror = () => {
      clearTimeout(timer);
      reject(new Error("Could not connect to the local Tess relay."));
    };
    ws.onclose = () => {
      if (socket === ws) socket = null;
      stopKeepAlive();
      void updateState({ connected: false });
      void stored().then((values) => {
        if (values.browserId && values.token && values.relayPort) scheduleReconnect();
      });
    };
    ws.onmessage = (event) => void handleRelayMessage(event);
  });

const send = (message) => {
  if (socket === null || socket.readyState !== WebSocket.OPEN) {
    throw new Error("The Tess relay is not connected.");
  }
  socket.send(JSON.stringify(message));
};

const scheduleReconnect = () => {
  if (reconnectTimer !== null) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void reconnect().catch(() => scheduleReconnect());
  }, 2500);
};

const pair = async (pairingText) => {
  const match = pairingText
    .trim()
    .match(/^(\d{2,5})\s*:\s*([0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4})$/i);
  if (!match) throw new Error("Paste the pairing text as port:CODE, for example 45123:ABCD-EFGH.");
  const relayPort = Number(match[1]);
  const code = match[2].toUpperCase();
  const ws = await openSocket(relayPort);
  const waiting = waitForHandshake();
  ws.send(JSON.stringify({ type: "hello", code, browserName: browserName() }));
  const message = await waiting;
  if (
    message.type !== "paired" ||
    typeof message.browserId !== "string" ||
    typeof message.token !== "string"
  ) {
    throw new Error("Tess did not accept that pairing code.");
  }
  await chrome.storage.local.set({ browserId: message.browserId, token: message.token, relayPort });
  await updateState({ connected: true, browserId: message.browserId, relayPort, lastError: null });
  return publicState();
};

const reconnect = async () => {
  const values = await stored();
  if (!values.browserId || !values.token || !values.relayPort) {
    await updateState({ connected: false, browserId: null, relayPort: null });
    return publicState();
  }
  const ws = await openSocket(Number(values.relayPort));
  const challenge = new Promise((resolve, reject) => {
    const started = Date.now();
    const check = () => {
      if (challengeNonce) resolve(challengeNonce);
      else if (Date.now() - started > 5000)
        reject(new Error("The Tess relay did not send a pairing challenge."));
      else setTimeout(check, 20);
    };
    check();
  });
  const nonce = await challenge;
  const proof = await hmacProof(String(values.token), String(nonce));
  const waiting = waitForHandshake();
  ws.send(
    JSON.stringify({
      type: "hello",
      browserId: values.browserId,
      proof,
      browserName: browserName(),
    }),
  );
  const message = await waiting;
  if (message.type !== "ready") throw new Error("Tess rejected this browser's pairing.");
  await updateState({
    connected: true,
    browserId: String(values.browserId),
    relayPort: Number(values.relayPort),
    lastError: null,
  });
  return publicState();
};

const waitForTabLoad = (tabId) =>
  new Promise((resolve) => {
    const timer = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener);
      resolve();
    }, 8000);
    const listener = (updatedTabId, changeInfo) => {
      if (updatedTabId === tabId && changeInfo.status === "complete") {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }
    };
    chrome.tabs.onUpdated.addListener(listener);
  });

const groupTab = async (tab) => {
  try {
    const groupId = await chrome.tabs.group({ tabIds: [tab.id] });
    await chrome.tabGroups.update(groupId, { title: "Tess", color: "purple", collapsed: true });
    return groupId;
  } catch {
    return undefined;
  }
};

const openTab = async (action) => {
  const sessionId = String(action.sessionId || "default");
  sessionRecord(sessionId).allowedOrigins = Array.isArray(action.allowedOrigins)
    ? action.allowedOrigins
    : [];
  assertAllowedUrl(String(action.url || ""), action.allowedOrigins);
  let tab;
  let shared = false;
  if (typeof action.sharedTabId === "number") {
    const shareId = String(action.shareId || "");
    const grant = sharedTabGrants.get(shareId);
    if (!grant || grant.tabId !== action.sharedTabId || grant.expiresAtMs <= Date.now()) {
      throw new Error("That tab was not shared from the Tess extension, or the share expired.");
    }
    sharedTabGrants.delete(shareId);
    const existing = await chrome.tabs.get(action.sharedTabId);
    assertAllowedUrl(existing?.url || "", action.allowedOrigins);
    shared = true;
    tab = await chrome.tabs.update(action.sharedTabId, { url: action.url });
  } else {
    tab = await chrome.tabs.create({ url: action.url, active: false });
  }
  if (!tab || typeof tab.id !== "number") throw new Error("The browser did not open a tab.");
  await waitForTabLoad(tab.id);
  tab = await chrome.tabs.get(tab.id);
  try {
    assertAllowedUrl(tab.url || action.url, action.allowedOrigins);
  } catch (error) {
    if (!shared) {
      try {
        await chrome.tabs.remove(tab.id);
      } catch {}
    }
    throw error;
  }
  rememberTab(sessionId, tab.id, shared);
  const groupId = shared ? undefined : await groupTab(tab);
  await showControlOverlay(tab.id, sessionId);
  return {
    tabId: tab.id,
    windowId: tab.windowId,
    ...(groupId === undefined ? {} : { groupId }),
    url: tab.url || action.url,
    title: tab.title || "",
    sharedByUser: shared,
  };
};

const resolveTabId = (action) => {
  if (typeof action.tabId === "number") return action.tabId;
  const owner = tabOwners.values().next().value;
  if (owner) {
    for (const [tabId, candidate] of tabOwners.entries()) {
      if (candidate.sessionId === action.sessionId) return tabId;
    }
  }
  for (const tabId of tabOwners.keys()) return tabId;
  throw new Error("Tess does not control a browser tab yet.");
};

const assertControlledTab = (action) => {
  const tabId = resolveTabId(action);
  const owner = tabOwners.get(tabId);
  if (!owner) throw new Error("That tab is not controlled by Tess.");
  if (action.sessionId && owner.sessionId !== action.sessionId) {
    throw new Error("That tab belongs to a different Tess browser session.");
  }
  return tabId;
};

function collectPageSnapshot() {
  const elements = Array.from(
    document.querySelectorAll(
      "a,button,input,textarea,select,[role='button'],[contenteditable='true']",
    ),
  ).slice(0, 160);
  const refs = elements
    .map((element, index) => {
      if (!(element instanceof HTMLElement)) return null;
      if (!element.dataset.tessRef) element.dataset.tessRef = `b${index + 1}`;
      const rect = element.getBoundingClientRect();
      const label =
        element.getAttribute("aria-label") ||
        element.getAttribute("placeholder") ||
        element.getAttribute("title") ||
        element.textContent ||
        element.getAttribute("value") ||
        "";
      return {
        ref: element.dataset.tessRef,
        role: element.getAttribute("role") || element.tagName.toLowerCase(),
        name: label.replace(/\s+/g, " ").trim().slice(0, 180),
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      };
    })
    .filter(Boolean);
  return {
    url: location.href,
    title: document.title,
    text: (document.body?.innerText || "").slice(0, 6000),
    refs,
  };
}

function clickPageRef(ref) {
  const element = document.querySelector(`[data-tess-ref="${CSS.escape(ref)}"]`);
  if (!(element instanceof HTMLElement))
    return { ok: false, error: `No element ${ref} is visible.` };
  element.scrollIntoView({ block: "center", inline: "center" });
  element.click();
  return { ok: true };
}

function typePageRef(ref, text, submit) {
  const element = document.querySelector(`[data-tess-ref="${CSS.escape(ref)}"]`);
  if (!(element instanceof HTMLElement))
    return { ok: false, error: `No element ${ref} is visible.` };
  element.scrollIntoView({ block: "center", inline: "center" });
  element.focus();
  if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
    element.value = text;
  } else if (element.isContentEditable) {
    element.textContent = text;
  } else {
    return { ok: false, error: `${ref} is not editable.` };
  }
  element.dispatchEvent(
    new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }),
  );
  element.dispatchEvent(new Event("change", { bubbles: true }));
  if (submit) {
    if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
      if (element.form) element.form.requestSubmit();
      else element.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    }
  }
  return { ok: true };
}

function showTessControlOverlay(sessionId) {
  const existing = document.getElementById("tess-control-overlay");
  if (existing) return { ok: true, alreadyVisible: true };
  const root = document.createElement("div");
  root.id = "tess-control-overlay";
  root.style.cssText =
    "position:fixed;top:12px;right:12px;z-index:2147483647;display:flex;align-items:center;gap:8px;padding:7px 9px;border-radius:999px;background:#2e1065;color:white;border:1px solid rgba(255,255,255,.35);box-shadow:0 8px 24px rgba(0,0,0,.28);font:12px -apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;";
  const label = document.createElement("span");
  label.textContent = "Tess is driving";
  const stop = document.createElement("button");
  stop.type = "button";
  stop.textContent = "Stop";
  stop.style.cssText =
    "border:0;border-radius:999px;padding:3px 8px;background:#dc2626;color:white;font:inherit;cursor:pointer;";
  stop.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    void chrome.runtime.sendMessage({ type: "pageStopSession", sessionId });
  });
  root.append(label, stop);
  document.documentElement.appendChild(root);
  return { ok: true };
}

function removeTessControlOverlay() {
  document.getElementById("tess-control-overlay")?.remove();
  return { ok: true };
}

const executeInTab = async (tabId, func, args = []) => {
  const [result] = await chrome.scripting.executeScript({ target: { tabId }, func, args });
  if (result?.result && typeof result.result === "object" && result.result.ok === false) {
    throw new Error(result.result.error || "The page action failed.");
  }
  return result?.result ?? {};
};

const showControlOverlay = async (tabId, sessionId) => {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      func: showTessControlOverlay,
      args: [sessionId],
    });
  } catch {}
};

const hideControlOverlay = async (tabId) => {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      func: removeTessControlOverlay,
    });
  } catch {}
};

const controlledActionTab = async (action) => {
  const tabId = assertControlledTab(action);
  const owner = tabOwners.get(tabId);
  if (owner && sessionRecord(owner.sessionId).handoff === true) {
    throw new Error("The user has control of this browser session until they continue.");
  }
  const tab = await chrome.tabs.get(tabId);
  assertAllowedUrl(tab.url || "", action.allowedOrigins);
  if (owner) await showControlOverlay(tabId, owner.sessionId);
  return tabId;
};

const captureTab = async (tabId) => {
  const target = { tabId };
  await chrome.debugger.attach(target, "1.3");
  try {
    const result = await chrome.debugger.sendCommand(target, "Page.captureScreenshot", {
      format: "png",
      captureBeyondViewport: false,
    });
    return { mimeType: "image/png", data: result.data };
  } finally {
    try {
      await chrome.debugger.detach(target);
    } catch {}
  }
};

const stopSession = async (sessionId) => {
  const record = controlledSessions.get(sessionId);
  if (!record) {
    throw new Error(
      "Tess no longer knows which tabs belong to that session, so she cannot safely claim it stopped.",
    );
  }
  const errors = [];
  for (const tabId of Array.from(record.ownedTabs)) {
    try {
      await chrome.tabs.remove(tabId);
      forgetTab(tabId);
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      if (/no tab with id/i.test(text)) forgetTab(tabId);
      else errors.push(`tab ${tabId}: ${text}`);
    }
  }
  for (const tabId of Array.from(record.sharedTabs)) {
    await hideControlOverlay(tabId);
    forgetTab(tabId);
  }
  if (errors.length > 0) {
    await setBadge();
    throw new Error(`Tess could not close every controlled tab (${errors.join("; ")}).`);
  }
  controlledSessions.delete(sessionId);
  await setBadge();
  return { ok: true };
};

const executeAction = async (action) => {
  const record = action.sessionId ? controlledSessions.get(String(action.sessionId)) : undefined;
  if (
    record?.handoff === true &&
    action.kind !== "continue" &&
    action.kind !== "handoff" &&
    action.kind !== "inspect" &&
    action.kind !== "stop"
  ) {
    throw new Error("The user has control of this browser session until they continue.");
  }
  switch (action.kind) {
    case "open":
      return openTab(action);
    case "read": {
      const tabId = await controlledActionTab(action);
      return executeInTab(tabId, collectPageSnapshot);
    }
    case "click": {
      const tabId = await controlledActionTab(action);
      return executeInTab(tabId, clickPageRef, [String(action.ref)]);
    }
    case "type": {
      const tabId = await controlledActionTab(action);
      return executeInTab(tabId, typePageRef, [
        String(action.ref),
        String(action.text || ""),
        action.submit === true,
      ]);
    }
    case "scroll": {
      const tabId = await controlledActionTab(action);
      return executeInTab(
        tabId,
        (deltaX, deltaY) => {
          window.scrollBy(deltaX || 0, deltaY || 0);
          return { ok: true, x: window.scrollX, y: window.scrollY };
        },
        [Number(action.deltaX || 0), Number(action.deltaY || 0)],
      );
    }
    case "screenshot": {
      const tabId = await controlledActionTab(action);
      return captureTab(tabId);
    }
    case "inspect": {
      const tabId = assertControlledTab(action);
      const tab = await chrome.tabs.get(tabId);
      const owner = tabOwners.get(tabId);
      return {
        ok: true,
        tabId,
        url: tab.url || "",
        title: tab.title || "",
        sharedByUser: owner?.shared === true,
      };
    }
    case "handoff": {
      const tabId = assertControlledTab(action);
      const tab = await chrome.tabs.update(tabId, { active: true });
      if (tab?.windowId) await chrome.windows.update(tab.windowId, { focused: true });
      const owner = tabOwners.get(tabId);
      if (owner) sessionRecord(owner.sessionId).handoff = true;
      await hideControlOverlay(tabId);
      await chrome.action.setBadgeText({ text: "YOU" });
      return { ok: true, handedOff: true };
    }
    case "continue": {
      const tabId = assertControlledTab(action);
      const tab = await chrome.tabs.get(tabId);
      assertAllowedUrl(tab.url || "", action.allowedOrigins);
      const owner = tabOwners.get(tabId);
      if (owner) {
        sessionRecord(owner.sessionId).handoff = false;
        await showControlOverlay(tabId, owner.sessionId);
      }
      await setBadge();
      return { ok: true, continued: true, tabId, url: tab.url || "", title: tab.title || "" };
    }
    case "closeTab": {
      const tabId = assertControlledTab(action);
      const owner = tabOwners.get(tabId);
      if (owner?.shared)
        throw new Error(
          "Tess cannot close a tab the user shared; stop only releases control of it.",
        );
      await chrome.tabs.remove(tabId);
      forgetTab(tabId);
      return { ok: true, closed: true };
    }
    case "stop":
      return stopSession(String(action.sessionId || ""));
    case "revokeSharedTabs": {
      const removed = sharedTabGrants.size;
      sharedTabGrants.clear();
      return { ok: true, removed };
    }
    default:
      throw new Error(`Unsupported browser action ${String(action.kind)}.`);
  }
};

const handleRelayMessage = async (event) => {
  let message;
  try {
    message = JSON.parse(String(event.data));
  } catch {
    return;
  }
  if (message.type === "challenge") {
    challengeNonce = message.nonce;
    return;
  }
  if (message.type === "paired" || message.type === "ready") {
    handshake?.resolve(message);
    handshake = null;
    return;
  }
  if (message.type === "sharedTab" || message.type === "shareTabRejected") {
    const shareId = String(message.shareId || "");
    const ack = shareAcks.get(shareId);
    if (ack) {
      shareAcks.delete(shareId);
      clearTimeout(ack.timer);
      if (message.type === "sharedTab") ack.resolve();
      else ack.reject(new Error("Tess did not accept that shared tab."));
    }
    return;
  }
  if (message.type === "error") {
    handshake?.reject(
      new Error(String(message.error || "The Tess relay rejected the connection.")),
    );
    handshake = null;
    await updateState({ connected: false, lastError: String(message.error || "relay error") });
    return;
  }
  if (message.type !== "command") return;
  try {
    const result = await executeAction(message.action || {});
    send({ type: "result", requestId: message.requestId, ok: true, result });
  } catch (error) {
    send({
      type: "result",
      requestId: message.requestId,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
  }
};

const waitForShareAck = (shareId) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      shareAcks.delete(shareId);
      reject(new Error("Tess did not confirm the shared tab."));
    }, 5000);
    shareAcks.set(shareId, { resolve, reject, timer });
  });

const shareCurrentTab = async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || typeof tab.id !== "number") throw new Error("There is no active tab to share.");
  if (!/^https?:/i.test(tab.url || "")) {
    throw new Error("Only normal http and https pages can be shared with Tess.");
  }
  const shareId = crypto.randomUUID();
  const grant = {
    shareId,
    tabId: tab.id,
    windowId: tab.windowId,
    url: tab.url || "",
    title: tab.title || "",
    expiresAtMs: Date.now() + 10 * 60_000,
  };
  sharedTabGrants.set(shareId, grant);
  try {
    const ack = waitForShareAck(shareId);
    send({ type: "shareTab", ...grant });
    await ack;
  } catch (error) {
    const pending = shareAcks.get(shareId);
    if (pending) clearTimeout(pending.timer);
    shareAcks.delete(shareId);
    sharedTabGrants.delete(shareId);
    throw error;
  }
  await updateState({});
  return { ...publicState(), shareMessage: "This tab is shared with Tess for one use." };
};

const unpair = async () => {
  for (const sessionId of Array.from(controlledSessions.keys())) {
    try {
      await stopSession(sessionId);
    } catch {}
  }
  sharedTabGrants.clear();
  closeSocket();
  await chrome.storage.local.remove(STORAGE_KEYS);
  await updateState({ connected: false, browserId: null, relayPort: null, lastError: null });
  return publicState();
};

const stopAll = async () => {
  const sessionIds = Array.from(controlledSessions.keys());
  const errors = [];
  for (const sessionId of sessionIds) {
    try {
      await stopSession(sessionId);
      try {
        send({ type: "userStop", sessionId });
      } catch {}
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }
  sharedTabGrants.clear();
  try {
    send({ type: "revokeSharedTabs" });
  } catch {}
  if (errors.length > 0) throw new Error(errors.join("; "));
  return publicState();
};

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  void (async () => {
    try {
      if (message.type === "popupPair") return await pair(String(message.pairingText || ""));
      if (message.type === "popupReconnect") return await reconnect();
      if (message.type === "popupUnpair") return await unpair();
      if (message.type === "popupStopAll") return await stopAll();
      if (message.type === "popupShareCurrentTab") return await shareCurrentTab();
      if (message.type === "pageStopSession" && typeof message.sessionId === "string") {
        await stopSession(message.sessionId);
        try {
          send({ type: "userStop", sessionId: message.sessionId });
        } catch {}
        return publicState();
      }
      return publicState();
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error), ...publicState() };
    }
  })().then(sendResponse);
  return true;
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "tess-reconnect") void reconnect().catch(() => undefined);
});
chrome.runtime.onStartup.addListener(() => void reconnect().catch(() => undefined));
chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create("tess-reconnect", { periodInMinutes: 1 });
  void reconnect().catch(() => undefined);
});
