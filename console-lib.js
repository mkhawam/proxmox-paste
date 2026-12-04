"use strict";

/*
 * Shared helpers for scripts injected into the console frame (content-script world).
 * Injected before typer / OCR scripts; idempotent.
 */
globalThis.__pveLib =
  globalThis.__pveLib ||
  (() => {
    const Z = "2147483647";
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    function findCanvas() {
      return (
        document.querySelector("#noVNC_container canvas") ||
        (/[?&]novnc=1/.test(location.search) ? document.querySelector("canvas") : null)
      );
    }

    /** kind: "ok" | "error" | "info" (info stays until replaced unless timeout given). */
    function toast(msg, kind = "ok", timeout = kind === "info" ? 0 : 3500) {
      let el = document.getElementById("pve-paste-toast");
      if (!el) {
        el = document.createElement("div");
        el.id = "pve-paste-toast";
        el.style.cssText =
          `position:fixed;bottom:16px;right:16px;z-index:${Z};padding:8px 12px;` +
          "border-radius:6px;font:13px system-ui,sans-serif;color:#fff;box-shadow:0 2px 8px #0006;" +
          "max-width:380px;white-space:pre-wrap;pointer-events:none;transition:opacity .3s";
        document.documentElement.appendChild(el);
      }
      el.textContent = msg;
      el.style.background = { ok: "#15803d", error: "#b91c1c", info: "#1f2937" }[kind];
      el.style.opacity = "1";
      clearTimeout(el._t);
      if (timeout) el._t = setTimeout(() => (el.style.opacity = "0"), timeout);
    }

    function hideToast() {
      const el = document.getElementById("pve-paste-toast");
      if (el) el.style.opacity = "0";
    }

    /** Copies the whole noVNC framebuffer into our own canvas and returns its ImageData. */
    function grab(canvas) {
      const c = document.createElement("canvas");
      c.width = canvas.width;
      c.height = canvas.height;
      const ctx = c.getContext("2d", { willReadFrequently: true });
      ctx.drawImage(canvas, 0, 0);
      return ctx.getImageData(0, 0, c.width, c.height);
    }

    const TILE = 16;

    /** Coarse per-tile fingerprints, used to tell "screen still changing" from "idle". */
    function tileHashes(img) {
      const { width: w, height: h, data: d } = img;
      const tw = Math.ceil(w / TILE);
      const th = Math.ceil(h / TILE);
      const out = new Uint32Array(tw * th);
      for (let y = 0; y < h; y += 2) {
        const row = Math.floor(y / TILE) * tw;
        for (let x = 0; x < w; x += 2) {
          const i = (y * w + x) * 4;
          const t = row + Math.floor(x / TILE);
          out[t] = (Math.imul(out[t] ^ (d[i] | (d[i + 1] << 8) | (d[i + 2] << 16)), 16777619) + x) >>> 0;
        }
      }
      return out;
    }

    function changedTiles(a, b) {
      if (!a || !b || a.length !== b.length) return Infinity;
      let n = 0;
      for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) n++;
      return n;
    }

    /**
     * True if the screen changed by more than a blinking cursor: the changed tiles don't
     * fit in a 3x3-tile box (a cursor can straddle up to 2x2 tiles depending on position).
     */
    function significantChange(a, b, width) {
      if (!a || !b || a.length !== b.length) return true;
      const tw = Math.ceil(width / TILE);
      let x0 = Infinity, y0 = Infinity, x1 = -1, y1 = -1;
      for (let i = 0; i < a.length; i++) {
        if (a[i] === b[i]) continue;
        const x = i % tw;
        const y = (i - x) / tw;
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
        if (x1 - x0 >= 3 || y1 - y0 >= 3) return true;
      }
      return false;
    }

    /** Most common colour in a sparse sample: the console background. */
    function backgroundColor(img) {
      const d = img.data;
      const counts = new Map();
      const step = Math.max(4, Math.floor(d.length / 4 / 5000)) * 4;
      for (let i = 0; i < d.length; i += step) {
        const k = (d[i] >> 4) | ((d[i + 1] >> 4) << 4) | ((d[i + 2] >> 4) << 8);
        counts.set(k, (counts.get(k) || 0) + 1);
      }
      let best = 0;
      let bestN = -1;
      for (const [k, n] of counts) if (n > bestN) (best = k), (bestN = n);
      return [(best & 15) * 16 + 8, ((best >> 4) & 15) * 16 + 8, ((best >> 8) & 15) * 16 + 8];
    }

    /** Bounding box (canvas px) of the bottom-most line of text on screen, or null. */
    function lastTextLine(img) {
      const { width: w, height: h, data: d } = img;
      const [br, bg, bb] = backgroundColor(img);
      const ink = (i) => Math.abs(d[i] - br) + Math.abs(d[i + 1] - bg) + Math.abs(d[i + 2] - bb) > 90;
      const rowHasInk = (y) => {
        for (let x = 0; x < w; x++) if (ink((y * w + x) * 4)) return true;
        return false;
      };

      // Walk up from the bottom; skip bands too thin to be text (e.g. a lone underline cursor).
      let y = h - 1;
      let y0;
      let y1;
      for (;;) {
        while (y >= 0 && !rowHasInk(y)) y--;
        if (y < 0) return null;
        y1 = y0 = y; // y0 = topmost row with ink in this band
        // Allow at most 1 blank pixel row inside a text line so adjacent lines don't merge.
        for (let yy = y1 - 1; yy >= 0 && y1 - yy < 48 && y0 - yy <= 2; yy--) {
          if (rowHasInk(yy)) y0 = yy;
        }
        if (y1 - y0 + 1 >= 6) break;
        y = y0 - 1;
      }

      let x0 = w;
      let x1 = 0;
      for (let y = y0; y <= y1; y++) {
        for (let x = 0; x < w; x++) {
          if (ink((y * w + x) * 4)) {
            if (x < x0) x0 = x;
            if (x > x1) x1 = x;
          }
        }
      }
      // Pad so glyph edges aren't clipped.
      const pad = 4;
      return {
        x: Math.max(0, x0 - pad),
        y: Math.max(0, y0 - pad),
        w: Math.min(w, x1 + pad + 1) - Math.max(0, x0 - pad),
        h: Math.min(h, y1 + pad + 1) - Math.max(0, y0 - pad),
      };
    }

    /** Cheap fingerprint of a region, to avoid re-OCRing an unchanged line. */
    function regionKey(img, r) {
      const { width: w, data: d } = img;
      let hsh = 2166136261;
      for (let y = r.y; y < r.y + r.h; y++) {
        for (let x = r.x; x < r.x + r.w; x++) {
          const i = (y * w + x) * 4;
          hsh = Math.imul(hsh ^ (d[i] + d[i + 1] + d[i + 2]), 16777619);
        }
      }
      return hsh >>> 0;
    }

    /**
     * Crops a rect (canvas pixels) from `source` (canvas or ImageData) and prepares it for
     * Tesseract: upscaled, grayscale, dark-on-light, white margin. Returns a PNG data URL.
     */
    function prepareForOcr(source, r) {
      let src = source;
      if (typeof source.getContext !== "function") {
        src = document.createElement("canvas");
        src.width = source.width;
        src.height = source.height;
        src.getContext("2d").putImageData(source, 0, 0);
      }
      const scale = Math.max(1, Math.min(3, 4000 / Math.max(r.w, r.h)));
      const W = Math.round(r.w * scale);
      const H = Math.round(r.h * scale);

      const work = document.createElement("canvas");
      work.width = W;
      work.height = H;
      const ctx = work.getContext("2d");
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(src, r.x, r.y, r.w, r.h, 0, 0, W, H);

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

    /** OCR via the background page (no clipboard side effects). */
    async function ocrText(dataUrl) {
      const res = await browser.runtime.sendMessage({ type: "ocr-text", dataUrl });
      if (!res || !res.ok) throw new Error(res ? res.error : "OCR unavailable");
      return res.text;
    }

    /** OCR text of the bottom-most text line, minus a trailing cursor glyph. */
    async function readLastLine(canvas, img = grab(canvas)) {
      const r = lastTextLine(img);
      if (!r) return { text: "", key: 0 };
      const text = (await ocrText(prepareForOcr(img, r))).trimEnd().split("\n").pop();
      return { text: cleanLine(text), key: regionKey(img, r) };
    }

    /** Strips a trailing cursor that OCR may read as _ | - — . ' etc. */
    function cleanLine(text) {
      return text.replace(/[\s_|█▌▍▎▏\-—–.,'`"]+$/u, "");
    }

    const PROMPT_END = /[$#>%]$/;
    const norm = (s) => s.replace(/\s+/g, "");

    /**
     * Does this last line look like a shell prompt? Either it ends in a prompt character,
     * or it is exactly the prompt we read before typing (covers consistent OCR misreads,
     * e.g. "$" read as "S"). Exact match only: the command line itself starts with the
     * prompt too, and must not count.
     */
    function isPrompt(line, learned) {
      if (PROMPT_END.test(line)) return true;
      return !!learned && norm(line) === norm(learned);
    }

    return {
      sleep, findCanvas, toast, hideToast, grab, tileHashes, changedTiles, significantChange,
      lastTextLine, regionKey, prepareForOcr, ocrText, readLastLine, isPrompt, PROMPT_END,
    };
  })();

true;
