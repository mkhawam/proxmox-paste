"use strict";

/**
 * Runs inside the page (MAIN world) in every frame of the tab.
 * Must be fully self-contained: it is serialized and injected.
 *
 * noVNC (KVM consoles): dispatches synthetic keydown/keyup events on the
 * noVNC canvas. Proxmox uses QEMU extended key events, so the physical
 * `code` (scancode) is what the VM receives -> assumes a US layout in the guest.
 *
 * xterm.js (node shell / LXC consoles): dispatches a synthetic paste event.
 */
function pveTypeText(text, delayMs) {
  const canvas =
    document.querySelector("#noVNC_container canvas") ||
    (/[?&]novnc=1/.test(location.search) ? document.querySelector("canvas") : null);
  const xterm = document.querySelector(".xterm-helper-textarea");

  if (!canvas && !xterm) return { ok: false };

  if (!canvas && xterm) {
    const dt = new DataTransfer();
    dt.setData("text/plain", text);
    xterm.focus();
    xterm.dispatchEvent(
      new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true })
    );
    return { ok: true, mode: "xterm", typed: text.length, skipped: 0 };
  }

  if (window.__pvePaste && window.__pvePaste.busy) return { ok: false, busy: true };

  // US keyboard layout: char -> [code, shift]
  const table = {
    " ": ["Space", false], "\n": ["Enter", false], "\t": ["Tab", false],
    "-": ["Minus", false], "_": ["Minus", true],
    "=": ["Equal", false], "+": ["Equal", true],
    "[": ["BracketLeft", false], "{": ["BracketLeft", true],
    "]": ["BracketRight", false], "}": ["BracketRight", true],
    "\\": ["Backslash", false], "|": ["Backslash", true],
    ";": ["Semicolon", false], ":": ["Semicolon", true],
    "'": ["Quote", false], "\"": ["Quote", true],
    ",": ["Comma", false], "<": ["Comma", true],
    ".": ["Period", false], ">": ["Period", true],
    "/": ["Slash", false], "?": ["Slash", true],
    "`": ["Backquote", false], "~": ["Backquote", true],
  };
  "!@#$%^&*()".split("").forEach((c, i) => {
    table[c] = ["Digit" + ((i + 1) % 10), true];
  });
  const specialKey = { "\n": "Enter", "\t": "Tab" };

  const lookup = (ch) => {
    if (ch >= "a" && ch <= "z") return { key: ch, code: "Key" + ch.toUpperCase(), shift: false };
    if (ch >= "A" && ch <= "Z") return { key: ch, code: "Key" + ch, shift: true };
    if (ch >= "0" && ch <= "9") return { key: ch, code: "Digit" + ch, shift: false };
    const t = table[ch];
    return t ? { key: specialKey[ch] || ch, code: t[0], shift: t[1] } : null;
  };

  const keys = [];
  let skipped = 0;
  for (const ch of text.replace(/\r\n?/g, "\n")) {
    const k = lookup(ch);
    if (k) keys.push(k);
    else skipped++;
  }

  const state = (window.__pvePaste = { busy: true, abort: false });
  const send = (type, key, code, shiftKey, location = 0) =>
    canvas.dispatchEvent(
      new KeyboardEvent(type, { key, code, shiftKey, location, bubbles: true, cancelable: true })
    );
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // While typing, swallow the user's real key events so they can't reach the VM
  // (e.g. Alt/Shift still held from the shortcut, or an Enter pressed too early).
  // Esc aborts the paste.
  const blockRealKeys = (e) => {
    if (!e.isTrusted) return;
    e.stopImmediatePropagation();
    e.preventDefault();
    if (e.type === "keydown" && e.key === "Escape") state.abort = true;
  };
  for (const t of ["keydown", "keyup", "keypress"]) window.addEventListener(t, blockRealKeys, true);

  // Release any modifiers noVNC thinks are held (e.g. Alt+Shift from Alt+Shift+V).
  // noVNC ignores keyups for keys it doesn't consider pressed.
  const modifiers = [
    ["Alt", "AltLeft", 1], ["Alt", "AltRight", 2],
    ["Shift", "ShiftLeft", 1], ["Shift", "ShiftRight", 2],
    ["Control", "ControlLeft", 1], ["Control", "ControlRight", 2],
    ["Meta", "MetaLeft", 1], ["Meta", "MetaRight", 2],
  ];
  for (const [key, code, loc] of modifiers) send("keyup", key, code, false, loc);

  // Put keyboard focus back on the console (e.g. away from a toolbar button).
  try {
    window.focus();
    canvas.focus();
  } catch (_) {
    /* ignore */
  }

  (async () => {
    let shift = false;
    try {
      await sleep(150);
      for (const k of keys) {
        if (state.abort) break;
        if (k.shift !== shift) {
          shift = k.shift;
          send(shift ? "keydown" : "keyup", "Shift", "ShiftLeft", shift, 1);
        }
        send("keydown", k.key, k.code, shift);
        send("keyup", k.key, k.code, shift);
        // Give the guest a little extra time after newlines (shell prompts etc.)
        const wait = k.code === "Enter" ? Math.max(delayMs, 50) : delayMs;
        if (wait > 0) await sleep(wait);
      }
    } finally {
      if (shift) send("keyup", "Shift", "ShiftLeft", false, 1);
      for (const t of ["keydown", "keyup", "keypress"]) window.removeEventListener(t, blockRealKeys, true);
      state.busy = false;
    }
  })();

  return { ok: true, mode: "vnc", typed: keys.length, skipped };
}

/** Runs in the page: aborts an in-progress typing run. */
function pveStop() {
  if (window.__pvePaste && window.__pvePaste.busy) {
    window.__pvePaste.abort = true;
    return true;
  }
  return false;
}

async function getActiveTabId() {
  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  if (!tab) throw new Error("No active tab.");
  return tab.id;
}

async function runInAllFrames(func, args = [], tabId = null) {
  tabId = tabId ?? (await getActiveTabId());
  const results = await browser.scripting.executeScript({
    target: { tabId, allFrames: true },
    world: "MAIN",
    func,
    args,
  });
  return results.map((r) => r.result).filter(Boolean);
}

/** Returns { ok, mode, typed, skipped } or throws with a user-facing message. */
async function typeIntoActiveTab(text, delayMs, tabId = null) {
  if (!text) throw new Error("Nothing to paste.");
  const results = await runInAllFrames(pveTypeText, [text, delayMs], tabId);
  const hit = results.find((r) => r.ok);
  if (hit) return hit;
  if (results.some((r) => r.busy)) throw new Error("Already typing — press Stop first.");
  throw new Error("No Proxmox noVNC or xterm.js console found on this tab.");
}

async function stopActiveTab() {
  const results = await runInAllFrames(pveStop);
  return results.some(Boolean);
}

/** Injects the OCR selection overlay; only the frame holding a noVNC canvas activates. */
async function startOcrSelect(tabId = null) {
  tabId = tabId ?? (await getActiveTabId());
  const results = await browser.scripting.executeScript({
    target: { tabId, allFrames: true },
    files: ["ocr-select.js"],
  });
  if (!results.some((r) => r.result === true)) {
    throw new Error("No noVNC console found on this tab.");
  }
}

/* ---------- Per-host integration (toolbar buttons + VNC clipboard sync) ---------- */

const hostPattern = (hostname) => `*://${hostname}/*`;
const scriptId = (hostname) => `pve-host-${hostname}`;

async function registerHost(hostname) {
  const id = scriptId(hostname);
  const existing = await browser.scripting.getRegisteredContentScripts({ ids: [id] });
  if (existing.length) return;
  await browser.scripting.registerContentScripts([
    {
      id,
      matches: [hostPattern(hostname)],
      js: ["content.js"],
      allFrames: true,
      runAt: "document_idle",
      persistAcrossSessions: true,
    },
  ]);
}

async function unregisterHost(hostname) {
  try {
    await browser.scripting.unregisterContentScripts({ ids: [scriptId(hostname)] });
  } catch (_) {
    /* not registered */
  }
  const { hosts } = await browser.storage.local.get({ hosts: [] });
  await browser.storage.local.set({ hosts: hosts.filter((h) => h !== hostname) });
}

async function getHosts() {
  return (await browser.storage.local.get({ hosts: [] })).hosts;
}

async function getDelay() {
  const { delayMs } = await browser.storage.local.get({ delayMs: 5 });
  return delayMs;
}
