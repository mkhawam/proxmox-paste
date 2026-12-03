"use strict";

/*
 * Injected into every frame of the tab. In the frame that holds the noVNC canvas,
 * shows a crosshair overlay; the dragged rectangle is cropped from the canvas,
 * cleaned up for OCR and sent to the background page, which copies the result.
 * The final expression value (true/false) tells the caller whether it activated.
 */
(() => {
  const canvas =
    document.querySelector("#noVNC_container canvas") ||
    (/[?&]novnc=1/.test(location.search) ? document.querySelector("canvas") : null);
  if (!canvas) return false;
  if (document.getElementById("pve-ocr-overlay")) return true;

  const Z = "2147483647";

  function toast(msg, isError = false, sticky = false) {
    let el = document.getElementById("pve-paste-toast");
    if (!el) {
      el = document.createElement("div");
      el.id = "pve-paste-toast";
      el.style.cssText =
        `position:fixed;bottom:16px;right:16px;z-index:${Z};padding:8px 12px;` +
        "border-radius:6px;font:13px system-ui,sans-serif;color:#fff;box-shadow:0 2px 8px #0006;" +
        "max-width:360px;white-space:pre-wrap;pointer-events:none;transition:opacity .3s";
      document.documentElement.appendChild(el);
    }
    el.textContent = msg;
    el.style.background = isError ? "#b91c1c" : sticky ? "#1f2937" : "#15803d";
    el.style.opacity = "1";
    clearTimeout(el._t);
    if (!sticky) el._t = setTimeout(() => (el.style.opacity = "0"), 3500);
  }

  const overlay = document.createElement("div");
  overlay.id = "pve-ocr-overlay";
  overlay.style.cssText =
    `position:fixed;inset:0;z-index:${Z};cursor:crosshair;background:rgba(0,0,0,.25);user-select:none`;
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
      dataUrl = cropForOcr(sel);
    } catch (err) {
      toast("Couldn't read the console image: " + err.message, true);
      return;
    }
    if (!dataUrl) {
      toast("Selection is outside the console.", true);
      return;
    }

    toast("Reading text…", false, true);
    const res = await browser.runtime.sendMessage({ type: "ocr", dataUrl });
    if (!res || !res.ok) toast("OCR failed: " + (res ? res.error : "no response"), true);
    else if (!res.text) toast("No text recognised in that area.", true);
    else {
      const preview = res.text.length > 120 ? res.text.slice(0, 120) + "…" : res.text;
      toast(`Copied ${res.text.length} chars:\n${preview}`);
    }
  });

  /** Crops the selection from the noVNC canvas at native resolution and preprocesses it. */
  function cropForOcr(sel) {
    const cr = canvas.getBoundingClientRect();
    const left = Math.max(sel.left, cr.left);
    const top = Math.max(sel.top, cr.top);
    const right = Math.min(sel.right, cr.right);
    const bottom = Math.min(sel.bottom, cr.bottom);
    if (right - left < 3 || bottom - top < 3) return null;

    const sx = canvas.width / cr.width;
    const sy = canvas.height / cr.height;
    const x = (left - cr.left) * sx;
    const y = (top - cr.top) * sy;
    const w = (right - left) * sx;
    const h = (bottom - top) * sy;

    // Upscale small console fonts; Tesseract works best around 30px text height.
    const scale = Math.max(1, Math.min(3, 4000 / Math.max(w, h)));
    const W = Math.round(w * scale);
    const H = Math.round(h * scale);

    const work = document.createElement("canvas");
    work.width = W;
    work.height = H;
    const ctx = work.getContext("2d");
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(canvas, x, y, w, h, 0, 0, W, H);

    // Grayscale, and invert light-on-dark consoles to dark-on-light.
    const img = ctx.getImageData(0, 0, W, H);
    const d = img.data;
    let sum = 0;
    for (let i = 0; i < d.length; i += 4) {
      const g = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
      d[i] = d[i + 1] = d[i + 2] = g;
      sum += g;
    }
    if (sum / (d.length / 4) < 128) {
      for (let i = 0; i < d.length; i += 4) d[i] = d[i + 1] = d[i + 2] = 255 - d[i];
    }
    ctx.putImageData(img, 0, 0);

    // White margin helps Tesseract with text touching the edges.
    const pad = 16;
    const out = document.createElement("canvas");
    out.width = W + pad * 2;
    out.height = H + pad * 2;
    const octx = out.getContext("2d");
    octx.fillStyle = "#fff";
    octx.fillRect(0, 0, out.width, out.height);
    octx.drawImage(work, pad, pad);
    return out.toDataURL("image/png");
  }

  return true;
})();
