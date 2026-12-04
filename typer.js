"use strict";

/**
 * Runs in the console frame's content-script world (console-lib.js is injected first).
 * Must be self-contained apart from globalThis.__pveLib: it is serialized and injected.
 *
 * noVNC (KVM consoles): dispatches synthetic keydown/keyup events on the noVNC canvas.
 * Proxmox uses QEMU extended key events, so the physical `code` (scancode) is what the
 * VM receives -> assumes a US layout in the guest.
 *
 * With waitForCommands, multi-line text is typed one line at a time: after each Enter it
 * waits until the screen settles and the last line on screen is a shell prompt again
 * (read via OCR), so commands that read stdin don't swallow the following lines.
 *
 * xterm.js (node shell / LXC consoles): dispatches a synthetic paste event.
 */
function pveTypeText(text, delayMs, waitForCommands) {
  const L = globalThis.__pveLib;
  const canvas = L.findCanvas();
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

  const running = globalThis.__pvePaste;
  if (running && running.busy) {
    // Triggering paste again while waiting for a command = "continue now".
    if (running.waiting) {
      running.skipWait = true;
      return { ok: true, continued: true };
    }
    return { ok: false, busy: true };
  }

  // US keyboard layout: char -> [code, shift]
  const table = {
    " ": ["Space", false], "\t": ["Tab", false],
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

  const lookup = (ch) => {
    if (ch >= "a" && ch <= "z") return { key: ch, code: "Key" + ch.toUpperCase(), shift: false };
    if (ch >= "A" && ch <= "Z") return { key: ch, code: "Key" + ch, shift: true };
    if (ch >= "0" && ch <= "9") return { key: ch, code: "Digit" + ch, shift: false };
    const t = table[ch];
    return t ? { key: ch === "\t" ? "Tab" : ch, code: t[0], shift: t[1] } : null;
  };

  let skipped = 0;
  let typed = 0;
  const lines = text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => {
      const keys = [];
      for (const ch of line) {
        const k = lookup(ch);
        if (k) keys.push(k);
        else skipped++;
      }
      typed += keys.length;
      return keys;
    });
  const enters = lines.length - 1;
  typed += enters;

  // Only wait between lines when there are at least two commands with content.
  const smart = !!waitForCommands && lines.filter((l) => l.length).length > 1;

  const state = (globalThis.__pvePaste = { busy: true, abort: false, blocking: true });
  const send = (type, key, code, shiftKey, location = 0) =>
    canvas.dispatchEvent(
      new KeyboardEvent(type, { key, code, shiftKey, location, bubbles: true, cancelable: true })
    );
  const sleep = L.sleep;

  // While typing, swallow the user's real key events so they can't reach the VM (e.g.
  // Alt/Shift still held from the shortcut). While waiting for a command, keys pass
  // through so the user can answer prompts. Esc always stops the paste.
  const onRealKey = (e) => {
    if (!e.isTrusted) return;
    if (e.type === "keydown" && e.key === "Escape") state.abort = true;
    if (state.blocking) {
      e.stopImmediatePropagation();
      e.preventDefault();
    }
  };
  const keyEvents = ["keydown", "keyup", "keypress"];
  for (const t of keyEvents) window.addEventListener(t, onRealKey, true);

  // Release any modifiers noVNC thinks are held (e.g. Alt+Shift from Alt+Shift+V).
  // noVNC ignores keyups for keys it doesn't consider pressed.
  const modifiers = [
    ["Alt", "AltLeft", 1], ["Alt", "AltRight", 2],
    ["Shift", "ShiftLeft", 1], ["Shift", "ShiftRight", 2],
    ["Control", "ControlLeft", 1], ["Control", "ControlRight", 2],
    ["Meta", "MetaLeft", 1], ["Meta", "MetaRight", 2],
  ];
  const releaseModifiers = () => {
    for (const [key, code, loc] of modifiers) send("keyup", key, code, false, loc);
  };
  releaseModifiers();

  try {
    window.focus();
    canvas.focus();
  } catch (_) {
    /* ignore */
  }

  let shift = false;
  const press = async (k) => {
    if (k.shift !== shift) {
      shift = k.shift;
      send(shift ? "keydown" : "keyup", "Shift", "ShiftLeft", shift, 1);
    }
    send("keydown", k.key, k.code, shift);
    send("keyup", k.key, k.code, shift);
    if (delayMs > 0) await sleep(delayMs);
  };
  const ENTER = { key: "Enter", code: "Enter", shift: false };

  /**
   * Resolves true once the command looks finished, false if aborted.
   * "prompt" mode: screen idle and the last text line ends like a shell prompt.
   * "idle" mode (no prompt recognised): screen idle for 1.5 s.
   */
  async function waitForCommand(mode, learned, lineNo, total) {
    const t0 = Date.now();
    let prev = null;
    let lastChange = Date.now();
    let lastKey = null;
    let lastOcr = 0;
    let lastRead = "";
    state.waiting = true;
    state.skipWait = false;
    try {
      await sleep(300);
      for (;;) {
        if (state.abort) return false;
        if (state.skipWait) return true;
        const img = L.grab(canvas);
        const hashes = L.tileHashes(img);
        // A blinking cursor only changes a small cluster of tiles; ignore that.
        if (L.significantChange(hashes, prev, img.width)) lastChange = Date.now();
        prev = hashes;
        const now = Date.now();
        const idle = now - lastChange;
        const secs = Math.round((now - t0) / 1000);
        L.toast(
          `Waiting for line ${lineNo}/${total} to finish… ${secs}s` +
            (lastRead ? `\nLast line: “${lastRead.slice(-60)}”` : "") +
            "\nEsc stops · Alt+Shift+V continues now",
          "info"
        );

        if (mode === "idle" && idle >= 1500) return true;

        // Read the last line once the screen settles, and in any case every 2 s
        // (so a constantly changing screen can't stall detection).
        const r = L.lastTextLine(img);
        const key = r ? L.regionKey(img, r) : 0;
        if (key !== lastKey && (idle >= 400 || now - lastOcr >= 2000)) {
          lastKey = key;
          lastOcr = now;
          try {
            const { text } = await L.readLastLine(canvas, img);
            lastRead = text;
            console.debug("Proxmox Paste: last line =", JSON.stringify(text));
            if (L.isPrompt(text, learned)) return true;
          } catch (e) {
            console.warn("Proxmox Paste: OCR failed, falling back to idle detection", e);
            mode = "idle";
          }
        }
        await sleep(250);
      }
    } finally {
      state.waiting = false;
    }
  }

  (async () => {
    let doneLines = 0;
    try {
      await sleep(150);

      let mode = null;
      let learned = "";
      if (smart) {
        L.toast("Reading the console prompt…", "info");
        try {
          const { text: prompt } = await L.readLastLine(canvas);
          console.debug("Proxmox Paste: prompt =", JSON.stringify(prompt));
          learned = prompt;
          mode = L.PROMPT_END.test(prompt) ? "prompt" : "idle";
        } catch (e) {
          console.warn("Proxmox Paste: OCR failed, falling back to idle detection", e);
          mode = "idle";
        }
      }

      const total = lines.filter((l) => l.length).length;
      let cmdNo = 0;
      for (let i = 0; i < lines.length; i++) {
        if (state.abort) break;
        state.blocking = true;
        releaseModifiers(); // user may have pressed keys while we were waiting
        shift = false;
        if (lines[i].length) cmdNo++;
        for (const k of lines[i]) {
          if (state.abort) break;
          await press(k);
        }
        if (state.abort) break;
        if (i < lines.length - 1) {
          await press(ENTER);
          await sleep(Math.max(delayMs, 50));
          const moreToType = lines.slice(i + 1).some((l) => l.length);
          if (smart && moreToType && lines[i].length) {
            if (shift) send("keyup", "Shift", "ShiftLeft", false, 1);
            shift = false;
            state.blocking = false;
            if (!(await waitForCommand(mode, learned, cmdNo, total))) break;
          }
        }
        doneLines = i + 1;
      }
    } finally {
      if (shift) send("keyup", "Shift", "ShiftLeft", false, 1);
      for (const t of keyEvents) window.removeEventListener(t, onRealKey, true);
      state.busy = false;
      if (state.abort) L.toast(`Paste stopped after ${doneLines} of ${lines.length} line(s).`, "error");
      else if (smart) L.toast("Paste finished.", "ok");
    }
  })();

  return { ok: true, mode: "vnc", typed, skipped, smart };
}

/** Runs in the console frame: aborts an in-progress typing run. */
function pveStop() {
  if (globalThis.__pvePaste && globalThis.__pvePaste.busy) {
    globalThis.__pvePaste.abort = true;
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
  await browser.scripting.executeScript({ target: { tabId, allFrames: true }, files: ["console-lib.js"] });
  const results = await browser.scripting.executeScript({
    target: { tabId, allFrames: true },
    func,
    args,
  });
  return results.map((r) => r.result).filter(Boolean);
}

/** Returns { ok, mode, typed, skipped, smart } or throws with a user-facing message. */
async function typeIntoActiveTab(text, delayMs, tabId = null) {
  if (!text) throw new Error("Nothing to paste.");
  const { waitForCommands } = await browser.storage.local.get({ waitForCommands: true });
  const results = await runInAllFrames(pveTypeText, [text, delayMs, waitForCommands], tabId);
  const hit = results.find((r) => r.ok);
  if (hit) return hit;
  if (results.some((r) => r.busy)) throw new Error("Already typing — press Stop (or Esc in the console) first.");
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
    files: ["console-lib.js", "ocr-select.js"],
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
