"use strict";

/*
 * Injected (after console-lib.js) into every frame of the tab. In the frame that holds
 * the noVNC canvas, shows a crosshair overlay; the dragged rectangle is cropped from the
 * canvas, cleaned up for OCR and sent to the background page, which copies the result.
 * The final expression value (true/false) tells the caller whether it activated.
 */
(() => {
  const L = globalThis.__pveLib;
  const canvas = L.findCanvas();
  if (!canvas) return false;
  if (document.getElementById("pve-ocr-overlay")) return true;

  const overlay = document.createElement("div");
  overlay.id = "pve-ocr-overlay";
  overlay.style.cssText =
    "position:fixed;inset:0;z-index:2147483647;cursor:crosshair;background:rgba(0,0,0,.25);user-select:none";
  const hint = document.createElement("div");
  hint.textContent = "Drag over the text to copy  ·  Esc to cancel";
  hint.style.cssText =
    "position:fixed;top:12px;left:50%;transform:translateX(-50%);padding:6px 12px;border-radius:6px;" +
    "background:#1f2937;color:#fff;font:13px system-ui,sans-serif;pointer-events:none";
  const box = document.createElement("div");
  box.style.cssText =
    "position:fixed;border:2px solid #e57000;background:rgba(229,112,0,.15);display:none;pointer-events:none";
  overlay.append(hint, box);
  document.documentElement.appendChild(overlay);

  let start = null;

  const cleanup = () => {
    overlay.remove();
    document.removeEventListener("keydown", onKey, true);
  };
  const onKey = (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      cleanup();
    }
  };
  document.addEventListener("keydown", onKey, true);

  overlay.addEventListener("mousedown", (e) => {
    e.preventDefault();
    start = { x: e.clientX, y: e.clientY };
    Object.assign(box.style, { display: "block", left: `${start.x}px`, top: `${start.y}px`, width: "0", height: "0" });
  });

  overlay.addEventListener("mousemove", (e) => {
    if (!start) return;
    Object.assign(box.style, {
      left: `${Math.min(start.x, e.clientX)}px`,
      top: `${Math.min(start.y, e.clientY)}px`,
      width: `${Math.abs(e.clientX - start.x)}px`,
      height: `${Math.abs(e.clientY - start.y)}px`,
    });
  });

  overlay.addEventListener("mouseup", async (e) => {
    if (!start) return;
    const sel = {
      left: Math.min(start.x, e.clientX),
      top: Math.min(start.y, e.clientY),
      right: Math.max(start.x, e.clientX),
      bottom: Math.max(start.y, e.clientY),
    };
    start = null;
    cleanup();
    if (sel.right - sel.left < 5 || sel.bottom - sel.top < 5) return;

    let dataUrl;
    try {
      const rect = toCanvasRect(sel);
      if (!rect) {
        L.toast("Selection is outside the console.", "error");
        return;
      }
      dataUrl = L.prepareForOcr(canvas, rect);
    } catch (err) {
      L.toast("Couldn't read the console image: " + err.message, "error");
      return;
    }

    L.toast("Reading text…", "info");
    const res = await browser.runtime.sendMessage({ type: "ocr", dataUrl });
    if (!res || !res.ok) L.toast("OCR failed: " + (res ? res.error : "no response"), "error");
    else if (!res.text) L.toast("No text recognised in that area.", "error");
    else {
      const preview = res.text.length > 120 ? res.text.slice(0, 120) + "…" : res.text;
      L.toast(`Copied ${res.text.length} chars:\n${preview}`);
    }
  });

  /** Maps a selection in viewport coordinates to canvas pixels (the canvas may be scaled). */
  function toCanvasRect(sel) {
    const cr = canvas.getBoundingClientRect();
    const left = Math.max(sel.left, cr.left);
    const top = Math.max(sel.top, cr.top);
    const right = Math.min(sel.right, cr.right);
    const bottom = Math.min(sel.bottom, cr.bottom);
    if (right - left < 3 || bottom - top < 3) return null;
    const sx = canvas.width / cr.width;
    const sy = canvas.height / cr.height;
    return {
      x: (left - cr.left) * sx,
      y: (top - cr.top) * sy,
      w: (right - left) * sx,
      h: (bottom - top) * sy,
    };
  }

  return true;
})();
