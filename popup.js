"use strict";

const $ = (id) => document.getElementById(id);
const textEl = $("text");
const delayEl = $("delay");
const statusEl = $("status");

let tab = null;
let hostname = null;

function setStatus(msg, kind = "") {
  statusEl.textContent = msg;
  statusEl.className = kind;
}

async function renderHost() {
  for (const id of ["host-on", "host-off", "host-na"]) $(id).hidden = true;
  if (!hostname) {
    $("host-na").hidden = false;
    return;
  }
  document.querySelectorAll(".hostname").forEach((el) => (el.textContent = hostname));
  const enabled =
    (await getHosts()).includes(hostname) &&
    (await browser.permissions.contains({ origins: [hostPattern(hostname)] }));
  $(enabled ? "host-on" : "host-off").hidden = false;
  $("autocopy").checked = (await browser.storage.local.get({ autoCopy: true })).autoCopy;
}

(async () => {
  [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  try {
    const u = new URL(tab.url);
    if (u.protocol === "https:" || u.protocol === "http:") hostname = u.hostname;
  } catch (_) {
    /* no URL access */
  }
  renderHost();

  delayEl.value = await getDelay();
  $("waitcmd").checked = (await browser.storage.local.get({ waitForCommands: true })).waitForCommands;
  try {
    textEl.value = await navigator.clipboard.readText();
  } catch (_) {
    /* user can paste manually */
  }
  textEl.focus();
  textEl.select();
})();

delayEl.addEventListener("change", () => {
  const delayMs = Math.max(0, Math.min(500, parseInt(delayEl.value, 10) || 0));
  delayEl.value = delayMs;
  browser.storage.local.set({ delayMs });
});

$("type").addEventListener("click", async () => {
  try {
    const res = await typeIntoActiveTab(textEl.value, parseInt(delayEl.value, 10) || 0);
    let msg =
      res.continued
        ? "Skipped the wait — continuing with the next line."
        : res.mode === "xterm"
        ? "Pasted into terminal."
        : res.smart
          ? "Typing line by line, waiting for each command (Esc in the console stops)…"
          : `Typing ${res.typed} keys…`;
    if (res.skipped) msg += ` Skipped ${res.skipped} unsupported character(s).`;
    setStatus(msg, "ok");
  } catch (e) {
    setStatus(e.message, "error");
  }
});

$("stop").addEventListener("click", async () => {
  try {
    setStatus((await stopActiveTab()) ? "Stopped." : "Nothing was typing.");
  } catch (e) {
    setStatus(e.message, "error");
  }
});

$("ocr").addEventListener("click", async () => {
  try {
    await startOcrSelect();
    window.close();
  } catch (e) {
    setStatus(e.message, "error");
  }
});

$("enable").addEventListener("click", () => {
  // permissions.request must be called synchronously inside the click handler.
  browser.permissions.request({ origins: [hostPattern(hostname)] }).then(async (granted) => {
    if (!granted) {
      setStatus("Permission not granted.", "error");
      return;
    }
    try {
      const hosts = await getHosts();
      if (!hosts.includes(hostname)) await browser.storage.local.set({ hosts: [...hosts, hostname] });
      await registerHost(hostname);
      // Activate right away on the open tab, no reload needed.
      await browser.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, files: ["content.js"] });
      setStatus(`Enabled on ${hostname}.`, "ok");
    } catch (e) {
      setStatus(e.message, "error");
    }
    renderHost();
  });
});

$("disable").addEventListener("click", async () => {
  await unregisterHost(hostname);
  await browser.permissions.remove({ origins: [hostPattern(hostname)] });
  setStatus(`Disabled on ${hostname}. Reload the page to remove the buttons.`);
  renderHost();
});

$("waitcmd").addEventListener("change", (e) => {
  browser.storage.local.set({ waitForCommands: e.target.checked });
});

$("autocopy").addEventListener("change", (e) => {
  browser.storage.local.set({ autoCopy: e.target.checked });
});
