# Chrome Reader — Standalone macOS Desktop App

Chrome Reader is available both as a Chrome Manifest V3 extension and as a **standalone macOS desktop application (`Chrome Reader.app`)** that runs independently from `/Applications`.

---

## Why Use the Standalone macOS `.app`?

- **No Chrome extension required:** Launches as a native Cocoa desktop window (`NSWindow` + `WKWebView` + `AVSpeechSynthesizer`) directly from `/Applications`.
- **No Chrome Enterprise allowlisting needed:** Ideal on managed workstations where policies restrict unpacked extensions or block `chrome.scripting` on protected hosts.
- **Full read-aloud feature parity:** Reuses Chrome Reader's core extraction, noise filtering, multilingual offline language detection, abbreviation-safe sentence segmentation, structure-aware prosody, voice overrides, document outline, Light/Dark/System themes, and keyboard shortcuts—storing all preferences strictly locally (`~/Library/Application Support/Chrome Reader/settings.json`).
- **Zero external APIs or symlinks:** Uses macOS's built-in `AVSpeechSynthesizer` (and standard Web Speech fallback in browser previews) with zero paid API keys, zero `chrome.tts` calls, and a clean symlink-free `.app` bundle.

---

## Building & Packaging from Source (Linux Build Host or macOS)

Requires Node.js (v20+; tested on `v24.22.1`), `npm`, `python3`, and `zip`.

```bash
npm ci
npm run package:macos
```

This runs the macOS desktop build and packaging pipeline:

1. **`npm run build:macos`** (`scripts/build-macos.mjs`):
   - Bundles the desktop TypeScript UI and extraction runtime (`src/desktop/desktop.ts`) into an inline-friendly browser IIFE (`desktop.js`) alongside bundled `pdfjs-dist` worker assets, desktop styles, and `desktop.html` (synchronized with `package.json` version).
   - Packages the native macOS JXA + Cocoa/WebKit/AVFoundation launcher (`src/desktop/macos/ChromeReader.sh` and `src/desktop/macos/app.jxa`), `Contents/Info.plist`, `Contents/PkgInfo`, and a multi-resolution `Contents/Resources/AppIcon.icns` into **`dist-desktop/Chrome Reader.app`** with `0755` executable permissions and zero symlinks.
2. **`npm run verify:macos`** (`scripts/verify-macos.mjs`):
   - Validates bundle layout, XML `Info.plist` keys, version parity with `package.json`, `AppIcon.icns` payload structure, POSIX `+x` executable modes, zero symlinks, JS/JXA/shell syntax checks, zero `chrome.tts` references, and zero committed secrets.
3. **`npm run package:macos`** (`scripts/package-macos.mjs`):
   - Runs `build:macos`, creates **`release/Chrome-Reader-<version>-macos.zip`** (e.g. `release/Chrome-Reader-1.1.3-macos.zip`) preserving `0100755` permissions and zero symlinks, and runs `verify:macos` against both the `.app` bundle and `.zip` archive.

To run the desktop automated test suite:

```bash
npm run test:desktop
```

To verify all Chrome extension gates remain green alongside the desktop additions:

```bash
npm test && npm run test:acceptance
```

---

## Transferring & Installing onto a Mac

1. Copy **`release/Chrome-Reader-<version>-macos.zip`** (for example `release/Chrome-Reader-1.1.3-macos.zip`) from the build host to your Mac.
2. Extract the archive on your Mac using **Finder** (double-click the `.zip`), or in **Terminal** using `ditto` (recommended on macOS to preserve bundle metadata and executable permissions) or `unzip`:
   ```bash
   ditto -xk Chrome-Reader-1.1.3-macos.zip ./extracted
   # or:
   unzip Chrome-Reader-1.1.3-macos.zip -d ./extracted
   ```
3. Drag **`Chrome Reader.app`** into **`/Applications`** (or copy it there via Finder / `mv`).

---

## First-Run Gatekeeper Handling (Unsigned `.app`)

Because `Chrome Reader.app` built from source on Linux is **not Developer ID code-signed or notarized**, macOS Gatekeeper will block a standard double-click on first launch. Use either option below:

### Option 1: Finder / System Settings (GUI)
1. Open `/Applications` in **Finder**.
2. **Right-click** (or **Control-click**) `Chrome Reader.app` and choose **Open**, then click **Open** in the confirmation dialog.
3. On **macOS Sequoia / Sonoma**, if macOS shows *"Chrome Reader.app was blocked to protect your Mac"*, click **Done**, open **System Settings → Privacy & Security**, scroll down to the **Security** section, click **Open Anyway** next to `Chrome Reader.app`, and authenticate.

### Option 2: Terminal (`xattr`)
Remove the macOS quarantine attribute after placing the app in `/Applications`:

```bash
xattr -dr com.apple.quarantine "/Applications/Chrome Reader.app"
```

Then launch **Chrome Reader** normally from `/Applications`, Spotlight, or Launchpad.

---

## macOS Permissions, Voices & Capture Workflows

### 1. Local Files, Drag-and-Drop & Pasted Text / Markdown
- **Drag and Drop / Open File (`Cmd+O` or `Open File…`):** Drop `.pdf`, `.md`, `.markdown`, `.txt`, or `.html` files anywhere onto the app window, choose them via **Open File…**, or use **Finder → Open With → Chrome Reader** (`CFBundleDocumentTypes` registers PDF, Markdown, plain text, and HTML files).
- **Paste Text or Markdown:** Open **Paste / Drop**, paste plain text or Markdown (ATX `#`–`######` headings, Setext headings, lists, blockquotes, inline formatting—fenced code blocks are automatically skipped), and click **Read Pasted Text**.

### 2. Public Web URLs & Public Google Docs
- Enter any `http://` or `https://` article URL, PDF URL, or public Google Docs URL into the URL bar and press **Enter** / **Read URL**.
- Web articles use `@mozilla/readability` + boilerplate removal; public Google Docs use HTML/text export and accessible fallback extraction.
- If a private document or SSO-protected URL redirects to an authentication wall (`accounts.google.com` or an SSO sign-in page), Chrome Reader surfaces guidance to use **Read Clipboard** or **Capture Browser** from your signed-in browser session instead.

### 3. Reading Authenticated Documents Without an Extension
Because the standalone desktop app runs outside Chrome's process and does not hold browser cookies, use either of these built-in macOS capture workflows for signed-in pages or private Google Docs:

- **Read Clipboard (`Cmd+Shift+V` or `Read Clipboard` via `NSPasteboard`):**
  1. Highlight text (or copy rich HTML/text with `Cmd+C`) in Chrome, Safari, or any Mac app.
  2. Click **Read Clipboard** in Chrome Reader. Rich HTML selections retain heading/list/paragraph structure; plain text and Markdown are parsed cleanly.
- **Capture Browser (`Cmd+Shift+B` or `Capture Browser` via Apple Events):**
  1. Keep your article or Google Doc open in a running browser (**Google Chrome**, **Google Chrome Canary**, **Arc**, **Brave Browser**, **Microsoft Edge**, or **Safari**).
  2. Click **Capture Browser** in Chrome Reader.
  3. On first use, macOS prompts: *"Chrome Reader wants access to control <Browser>."* Click **Allow** (**System Settings → Privacy & Security → Automation**).
  4. *(Optional, for live DOM / selection capture in Chromium browsers)*: In Chrome/Chromium, enable **View → Developer → Allow JavaScript from Apple Events** (or **Develop → Allow JavaScript from Apple Events** in Safari). When enabled, Chrome Reader captures selected text or the active page DOM directly from authenticated tabs; otherwise it falls back cleanly to fetching the active URL or prompting you to use **Read Clipboard**.

### 4. Installing High-Quality macOS System Voices (`AVSpeechSynthesizer`)
Chrome Reader uses macOS's built-in `AVSpeechSynthesizer` voices and automatically maps detected document/paragraph languages (`en-US`, `es-ES`, `fr-FR`, `de-DE`, `ja-JP`, `zh-CN`, `ko-KR`, etc.).
- To install Enhanced or Siri-quality voices on macOS:
  Open **System Settings → Accessibility → Spoken Content → System Voice → Manage Voices…**, download your preferred voices, and select overrides anytime in Chrome Reader's **Settings** drawer.

### 5. Keyboard Shortcuts (Inside App Window)
- `Space`: Play / Pause / Resume
- `ArrowLeft` / `J`: Previous sentence · `ArrowRight` / `L`: Next sentence
- `Shift+ArrowLeft` / `[`: Previous paragraph · `Shift+ArrowRight` / `]`: Next paragraph
- `ArrowUp` / `+` / `=`: Speed up (`+0.10x`, max `2.50x`) · `ArrowDown` / `-` / `_`: Speed down (`-0.10x`, min `0.75x`)
- `O`: Toggle Document Outline · `T`: Toggle Light / Dark theme · `Escape`: Close drawer or Stop

---

## Verification Boundary Matrix

Because this repository is built and verified on a **Linux (`x86_64`) build host** without Xcode, Swift, or `hdiutil`, automated checks verify all portable TypeScript logic, packaging structure, and syntax invariants on Linux, while native Cocoa/macOS runtime behaviors require launching `Chrome Reader.app` on an actual Mac:

| Area | Verified on Linux Build Host | Requires Launch on Real macOS |
|---|---|---|
| **TypeScript & Desktop Logic** | `npm run typecheck` (`strict: true`), `npm run test:desktop` (offline language detection, Markdown/URL/PDF/Google Docs/clipboard extraction, prosody/chunking, `SpeechEngine` + native speech/bridge wiring, UI state & shortcuts). | — |
| **Extension Regression Gates** | `npm test && npm run test:acceptance` (Chrome MV3 build, `verify-dist`, unit tests, CDP E2E, acceptance suite). | — |
| **`.app` Bundle & `.zip` Structure** | `npm run package:macos` & `npm run verify:macos`: valid XML `Info.plist`, `PkgInfo`, `package.json` version parity, `AppIcon.icns` header & PNG payloads, `0755` / `0100755` permissions, bundled IIFE `desktop.js` + `pdfjs-dist`, zero symlinks, zero `chrome.tts`, zero secrets, JS/JXA/shell syntax checks (`node --check` / `sh -n`). | — |
| **Gatekeeper & App Launch** | — | First-run Gatekeeper prompt (**Right-click → Open** / **Open Anyway** / `xattr -dr com.apple.quarantine`), `osascript -l JavaScript` launcher execution, and Finder **"Open With"** document activation. |
| **Cocoa Window & WebKit UI** | — | `NSApplication` / `NSWindow` / `NSMenu` lifecycle, `WKWebView` rendering of `desktop.html`, macOS drag-and-drop file URLs, and native `NSOpenPanel` file picker. |
| **Native Speech & Voices** | — | `AVSpeechSynthesizer` real audio output, `AVSpeechSynthesisVoice.speechVoices()` enumeration, rate/pitch mapping, and downloaded Enhanced/Siri voices. |
| **macOS Permissions & Capture** | — | `NSPasteboard` live rich HTML/text clipboard read, first-time macOS **Automation** permission prompt for Google Chrome / Safari, and authenticated Chrome tab DOM capture (**Allow JavaScript from Apple Events**). |
