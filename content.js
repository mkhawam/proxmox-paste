"use strict";

/*
 * Runs on Proxmox hosts the user enabled from the popup (all frames).
 *  - Main UI: adds "Paste" / "Copy" buttons next to the Console button.
 *  - noVNC frames: when the VM has Display → Clipboard = VNC (needs spice-vdagent
 *    in the guest), copies text the VM puts on its clipboard to the host clipboard.
 */
(() => {
  if (window.__pvePasteContent) return;
  window.__pvePasteContent = true;

  function toast(msg, isError = false) {
    let el = document.getElementById("pve-paste-toast");
    if (!el) {
      el = document.createElement("div");
      el.id = "pve-paste-toast";
      el.style.cssText =
        "position:fixed;bottom:16px;right:16px;z-index:2147483647;padding:8px 12px;" +
        "border-radius:6px;font:13px system-ui,sans-serif;color:#fff;box-shadow:0 2px 8px #0006;" +
        "max-width:360px;pointer-events:none;transition:opacity .3s";
      document.documentElement.appendChild(el);
    }
    el.textContent = msg;
    el.style.background = isError ? "#b91c1c" : "#15803d";
    el.style.opacity = "1";
    clearTimeout(el._t);
    el._t = setTimeout(() => (el.style.opacity = "0"), 3000);
  }

  /* ---------- Toolbar buttons in the Proxmox web UI ---------- */

  async function onPaste() {
    // Drop focus from the toolbar button, otherwise every Enter re-clicks it.
    if (document.activeElement) document.activeElement.blur();
    const res = await browser.runtime.sendMessage({ type: "toolbar-paste" });
    if (!res.ok) {
      toast(
        res.error.startsWith("No Proxmox")
          ? "Open the VM's Console tab first (in a separate console window, use Alt+Shift+V)."
          : res.error,
        true
      );
    } else if (res.continued) {
      toast("Skipped the wait — continuing with the next line.");
    } else if (res.smart) {
      toast("Typing line by line, waiting for each command to finish (Esc stops)…");
    } else if (res.mode === "xterm") {
      toast("Pasted into terminal.");
    } else {
      toast(`Typing ${res.typed} keys…` + (res.skipped ? ` (${res.skipped} unsupported skipped)` : ""));
    }
  }

  async function onCopy() {
    if (document.activeElement) document.activeElement.blur();
    const res = await browser.runtime.sendMessage({ type: "toolbar-copy" });
    if (!res.ok) toast("Open the VM's Console tab first (noVNC), then click Copy.", true);
  }

  function addToolbarButtons() {
    const Ext = window.wrappedJSObject && window.wrappedJSObject.Ext;
    if (!Ext || !Ext.ComponentQuery) return;

    for (const btn of Ext.ComponentQuery.query("pveConsoleButton")) {
      const tb = btn.up("toolbar");
      if (!tb || tb.down("#pvePasteBtn")) continue;

      let idx = tb.items.indexOf(btn) + 1;
      const add = (cfg) => tb.insert(idx++, cloneInto(cfg, window, { cloneFunctions: true }));

      add({
        xtype: "button",
        itemId: "pvePasteBtn",
        text: "Paste",
        iconCls: "fa fa-paste",
        tooltip: "Type the clipboard into the console (Alt+Shift+V)",
        handler: () => { onPaste(); },
      });
      if (btn.consoleType === "kvm" || btn.consoleType === "lxc") {
        add({
          xtype: "button",
          itemId: "pveCopyBtn",
          text: "Copy",
          iconCls: "fa fa-copy",
          tooltip: "Select text on the console and copy it (Alt+Shift+C)",
          handler: () => { onCopy(); },
        });
      }
    }
  }

  if (window === window.top) {
    setInterval(() => {
      try {
        addToolbarButtons();
      } catch (e) {
        console.debug("Proxmox Paste toolbar:", e);
      }
    }, 1000);
  }

  /* ---------- VNC clipboard (guest → host) ---------- */

  let last = null;
  setInterval(async () => {
    const ta = document.getElementById("noVNC_clipboard_text");
    if (!ta) return;
    const value = ta.value;
    if (last === null) {
      last = value; // baseline, don't copy whatever was there on load
      return;
    }
    if (value === last) return;
    last = value;
    // Ignore edits the user makes in the noVNC clipboard panel themselves.
    if (!value || document.activeElement === ta) return;
    const { autoCopy } = await browser.storage.local.get({ autoCopy: true });
    if (!autoCopy) return;
    const res = await browser.runtime.sendMessage({ type: "copy", text: value });
    if (res && res.ok) toast(`Copied from VM clipboard (${value.length} chars).`);
  }, 500);
})();
