"use strict";

/* ---------------- Clipboard ---------------- */

async function readClipboard() {
  try {
    return await navigator.clipboard.readText();
  } catch (_) {
    // Fallback for when the async clipboard API refuses in the background page.
    const ta = document.createElement("textarea");
    document.body.appendChild(ta);
    ta.focus();
    document.execCommand("paste");
    const text = ta.value;
    ta.remove();
    return text;
  }
}

async function writeClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch (_) {
    const ta = document.createElement("textarea");
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
  }
}

/* ---------------- OCR ---------------- */

let ocrWorkerPromise = null;

function getOcrWorker() {
  if (!ocrWorkerPromise) {
    const url = (p) => browser.runtime.getURL(p);
    ocrWorkerPromise = Tesseract.createWorker("eng", 1, {
      workerPath: url("vendor/tesseract/worker.min.js"),
      corePath: url("vendor/tesseract/tesseract-core-simd-lstm.wasm.js"),
      langPath: url("vendor/tesseract/lang"),
      workerBlobURL: false,
      cacheMethod: "none",
    }).then(async (worker) => {
      await worker.setParameters({
        tessedit_pageseg_mode: "6", // single uniform block of text — suits terminals
        preserve_interword_spaces: "1",
      });
      return worker;
    });
    ocrWorkerPromise.catch(() => (ocrWorkerPromise = null));
  }
  return ocrWorkerPromise;
}

async function ocr(dataUrl) {
  const worker = await getOcrWorker();
  const { data } = await worker.recognize(dataUrl);
  return data.text
    .split("\n")
    .map((l) => l.replace(/\s+$/, ""))
    .join("\n")
    .replace(/^\n+|\n+$/g, "");
}

/* ---------------- UI feedback ---------------- */

async function flashBadge(text, color) {
  await browser.action.setBadgeBackgroundColor({ color });
  await browser.action.setBadgeText({ text });
  setTimeout(() => browser.action.setBadgeText({ text: "" }), 2500);
}

/** Shows a short message at the bottom-right of the active tab. */
async function notifyTab(msg, isError) {
  try {
    await browser.scripting.executeScript({
      target: { tabId: await getActiveTabId() },
      func: (msg, isError) => {
        const el = document.createElement("div");
        el.textContent = "Proxmox Paste: " + msg;
        el.style.cssText =
          "position:fixed;bottom:16px;right:16px;z-index:2147483647;padding:8px 12px;border-radius:6px;" +
          "font:13px system-ui,sans-serif;color:#fff;box-shadow:0 2px 8px #0006;max-width:380px;" +
          `pointer-events:none;background:${isError ? "#b91c1c" : "#15803d"}`;
        document.documentElement.appendChild(el);
        setTimeout(() => el.remove(), 4000);
      },
      args: [msg, isError],
    });
  } catch (_) {
    /* page doesn't allow injection; badge still shows */
  }
}

async function pasteClipboard(tabId = null) {
  const text = await readClipboard();
  if (!text) throw new Error("Couldn't read the clipboard (or it's empty). Try the popup instead.");
  return typeIntoActiveTab(text, await getDelay(), tabId);
}

/* ---------------- Keyboard shortcuts ---------------- */

browser.commands.onCommand.addListener(async (command) => {
  try {
    if (command === "paste-clipboard") {
      const res = await pasteClipboard();
      await flashBadge(res.skipped ? String(res.skipped) : "✓", res.skipped ? "#d97706" : "#16a34a");
    } else if (command === "copy-region") {
      await startOcrSelect();
    }
  } catch (e) {
    console.warn("Proxmox Paste:", e);
    await flashBadge("!", "#dc2626");
    await notifyTab(e.message, true);
  }
});

/* ---------------- Messages from content scripts ---------------- */

browser.runtime.onMessage.addListener((msg, sender) => {
  const tabId = sender.tab && sender.tab.id;
  const wrap = (p) => p.then((r) => ({ ok: true, ...r }), (e) => ({ ok: false, error: e.message }));

  switch (msg && msg.type) {
    case "ocr":
      return wrap(
        ocr(msg.dataUrl).then(async (text) => {
          if (text) await writeClipboard(text);
          return { text };
        })
      );
    case "ocr-text":
      return wrap(ocr(msg.dataUrl).then((text) => ({ text })));
    case "copy":
      return wrap(writeClipboard(msg.text).then(() => ({})));
    case "toolbar-paste":
      return wrap(pasteClipboard(tabId));
    case "toolbar-copy":
      return wrap(startOcrSelect(tabId).then(() => ({})));
  }
  return undefined;
});

/* ---------------- Keep host content scripts registered ---------------- */

async function syncHosts() {
  for (const hostname of await getHosts()) {
    const granted = await browser.permissions.contains({ origins: [hostPattern(hostname)] });
    if (granted) await registerHost(hostname).catch((e) => console.warn(e));
    else await unregisterHost(hostname);
  }
}

browser.permissions.onRemoved.addListener(() => syncHosts());
syncHosts();
