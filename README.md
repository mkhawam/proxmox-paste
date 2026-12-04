# Proxmox Paste (Firefox / Zen extension)

Copy and paste for Proxmox VM consoles.

- **Paste into VM:** types your clipboard into the noVNC console as keystrokes. In xterm.js consoles, it pastes the text directly.
  - **Waits for each command:** multi-line pastes are typed one line at a time. After each Enter, it waits until the shell prompt (`#`, `$`, `>`, `%`) is back on screen (read via OCR) before typing the next line, so commands that read input (e.g. `apt` asking `[Y/n]`) don't swallow the rest. While it waits, your keyboard goes to the VM, so you can answer prompts. Esc stops the paste. If no shell prompt is recognised, it waits for the screen to stay still for 1.5 s instead. You can turn this off in the popup.
- **Copy from VM:**
  - **OCR:** drag a box over the console, and the text is read from the screen and copied. Works on any VM with no setup inside it.
  - **VNC clipboard:** if the VM has *Hardware → Display → Clipboard: VNC* set and `spice-vdagent` running, whatever the guest copies is copied to your clipboard automatically.

## Install

Build the package: `zip -r proxmox-paste.xpi manifest.json *.js popup.html popup.css icons vendor`

- **Permanent (Zen, or Firefox Dev/Nightly):** set `xpinstall.signatures.required` to `false` in `about:config`, then go to `about:addons` → gear icon → **Install Add-on From File…** and choose `proxmox-paste.xpi`.
- **Temporary:** `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on…** → `manifest.json`.

## Use

| Action | Shortcut | Proxmox toolbar | Popup |
|---|---|---|---|
| Paste clipboard into console | `Alt+Shift+V` | **Paste** | Type into console |
| Copy console text (OCR) | `Alt+Shift+C` | **Copy** | Select text on screen |
| Open popup | `Alt+Shift+P` | | |

To change the shortcuts, go to `about:addons` → gear icon → **Manage Extension Shortcuts**.

**Toolbar buttons:** open the popup on a Proxmox tab and click **Enable on <host>**. This grants access to that one host. It adds Paste and Copy next to the Console button (Start · Shutdown · Migrate · Console · **Paste** · **Copy** · More) and turns on VNC clipboard auto-copy. The toolbar buttons act on the console in the VM's *Console* tab. In a separate console window, use the shortcuts instead.

## Notes

- **Keyboard layout:** typing sends key positions, so the **guest must use a US keyboard layout**. It types ASCII only.
- **Dropped characters:** if characters get lost (for example in a BIOS or installer), raise *Delay per key* in the popup.
- **OCR limits:** OCR is English and works best on clean console text. Expect occasional mistakes like `l` and `1`, or `O` and `0`, so check before running pasted commands.
- **Requirements:** Firefox 128+ (or a Zen build based on it).
- **Bundled OCR:** [Tesseract.js](https://github.com/naptha/tesseract.js) v7 (Apache-2.0), in `vendor/tesseract/`.
