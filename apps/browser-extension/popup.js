const statusEl = document.querySelector("#status");
const detailsEl = document.querySelector("#details");
const errorEl = document.querySelector("#error");
const pairForm = document.querySelector("#pair-form");
const pairingInput = document.querySelector("#pairing");
const shareButton = document.querySelector("#share");
const stopButton = document.querySelector("#stop");
const unpairButton = document.querySelector("#unpair");

const send = (message) => chrome.runtime.sendMessage(message);

const render = (state) => {
  errorEl.textContent = state?.error || state?.lastError || state?.shareMessage || "";
  const connected = state?.connected === true;
  statusEl.textContent = connected ? "Paired" : "Not paired";
  statusEl.style.background = connected ? "#dcfce7" : "";
  statusEl.style.color = connected ? "#166534" : "";
  detailsEl.textContent = connected
    ? `${state.activeSessions || 0} active Tess session${state.activeSessions === 1 ? "" : "s"} · ${state.controlledTabs || 0} controlled tab${state.controlledTabs === 1 ? "" : "s"}`
    : "Ask Tess to start browser pairing, then paste the port:CODE text here.";
  shareButton.disabled = !connected;
  stopButton.disabled = !connected || !(state.activeSessions > 0 || state.sharedTabs > 0);
  unpairButton.disabled = !connected && !state?.browserId;
};

const refresh = async () => {
  const state = await send({ type: "popupStatus" });
  render(state || {});
};

pairForm.addEventListener("submit", (event) => {
  event.preventDefault();
  errorEl.textContent = "";
  send({ type: "popupPair", pairingText: pairingInput.value }).then((state) => {
    render(state || {});
    if (!state?.error) pairingInput.value = "";
  });
});

shareButton.addEventListener("click", () => {
  send({ type: "popupShareCurrentTab" }).then((state) => render(state || {}));
});

stopButton.addEventListener("click", () => {
  send({ type: "popupStopAll" }).then((state) => render(state || {}));
});

unpairButton.addEventListener("click", () => {
  send({ type: "popupUnpair" }).then((state) => render(state || {}));
});

chrome.runtime.onMessage.addListener((message) => {
  if (message.type === "bridgeState") render(message.state || {});
});

void refresh();
