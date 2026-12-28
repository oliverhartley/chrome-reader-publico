# Chrome Reader — Natural Read Aloud

A modern, locally loadable **Manifest V3 (MV3)** Chrome Side Panel extension that replaces legacy Read Aloud tools. Chrome Reader extracts readable content from web articles, highlighted selections, PDFs, and Google Docs, cleans spoken noise, applies structure-aware prosody and pacing, detects language automatically, and reads aloud using Chrome's built-in **Web Speech** (`window.speechSynthesis`) with zero external API keys or host permissions.

Designed from the ground up for **minimal permissions** and **Chrome Web Store** publishing (never requests `"tts"`, never calls `chrome.tts`, omits `"tabs"` and `host_permissions`, keeps description <= 132 characters, and stores all settings strictly locally in `chrome.storage.local`).

---

## Features

### Content Extraction & Spoken Noise Filtering
- **Web Articles:** Uses `@mozilla/readability` on a detached DOM clone (never mutates the live page), with automatic fallback to `<main>`, `[role="main"]`, `<article>`, or `<body>`.
- **Highlighted / Selected Text:** Supports reading active DOM selections via the **Selection** button, automatic selection-first routing when triggering the extension with text selected, or right-clicking selected text (`Read selected text aloud`) — including selections inside Chrome's built-in PDF viewer and Google Docs.
- **PDFs (Active Tab, `file://`, and Drag-and-Drop):** Powered by `pdfjs-dist` (`5.3.93`) with:
  - Per-band multi-column layout ordering (left column top-to-bottom, then right column)
  - Margin-only header/footer & `Page X of Y` suppression without stripping numbers inside body paragraphs
  - Soft-hyphen line-wrap rejoining and font-size/bold heading (`h1`–`h3`) & bullet/numbered list inference
  - Up to 25 MiB credentialed same-origin fetch for `http://`/`https://` PDF tabs, optional `file://` tab reading, or direct drag-and-drop / file selection of `.pdf`, `.txt`, and `.md` files in the Side Panel
- **Google Docs:** Ordered multi-strategy pipeline — selection first (when requested), same-origin `/export?format=html` (stripping `#cmnt` comment anchors/boxes and mapping `p.title`/`p.subtitle` to `h1`/`h2`), `/mobilebasic`, `/export?format=txt`, CSP-safe `DOCS_modelChunk` `<script>` parsing, and accessible DOM fallback.
- **Noise Filtering:** Strips navigation/aside/footer/cookie/share boilerplate, `<pre>` and fenced ` ``` ` code blocks, syntax-like inline `<code>` (preserving short prose terms like `HTTP`), raw URLs, and citation brackets (`[1]`, `[1, 2]`, `[12-15]`, `[citation needed]`, `[edit]`, `[ref]`), while keeping editorial brackets such as `[emphasis added]`.

### Structure-Aware Parsing & Prosody
- Parses semantic blocks in reading order: `h1`–`h6`, `p`, `blockquote`, `li`, and `figcaption`.
- Uses `Intl.Segmenter` with multilingual abbreviation protection so sentences do not split on titles/honorifics (`Mr.`, `Dr.`, `Prof.`, `M.`, `Sra.`, etc.), Latin/editorial abbreviations (`e.g.`, `i.e.`, `etc.`, `et al.`, `Fig.`, `z.B.`), initials (`J. R. R. Tolkien`), decimals/versions (`3.14`, `v2.4.1`), or ellipses.
- Caps spoken chunks at `260` characters (splitting cleanly at clause punctuation or word/grapheme boundaries for space-less scripts like Japanese, Chinese, and Thai) to avoid Chromium's ~15-second `speechSynthesis` stall.
- Applies distinct pre/post pauses, speech rate multipliers, and pitch offsets across headings, paragraphs, punctuation (`?`/`!`, `:`/`;`), blockquotes, list items, and figure captions.

### Automatic Language Detection & General Voice Mapping
- Detects document language via `chrome.i18n.detectLanguage()` (sampled up to 1,500 chars), falling back cleanly to `<html lang>` and `en-US`.
- Optional **Per-paragraph language switching** toggle switches voices mid-document for paragraphs with >= 40 alphabetic characters detected reliably at >= 70% confidence.
- General BCP-47 voice resolver handles any language detected by Chrome with bidirectional macrolanguage/legacy alias mapping (`zh-CN` ↔ `cmn-CN`, `zh-TW` ↔ `cmn-TW`, `zh-HK` ↔ `yue-HK`, `tl` ↔ `fil`, `no` ↔ `nb`, `iw` ↔ `he`), quality ranking, and custom per-language voice overrides in Settings.

### Built-in Web Speech Playback & Background Continuity
- Uses Chrome's built-in `window.speechSynthesis` inside the MV3 `offscreen` document (`AUDIO_PLAYBACK`) with zero API keys and zero `chrome.tts` usage.
- Live playback speed (`0.75x`–`2.50x`, `0.10x` `+`/`−` steps, and 1-click speed presets `0.8x`, `1.0x`, `1.1x`, `1.25x`, `1.5x`, `2.0x`), `Chunk X / Y` and `Elapsed / Remaining` indicators, and `chrome.storage.session` rehydration if Chrome suspends an idle offscreen context while paused or when the Side Panel closes and reopens.

### Chrome Side Panel UI, In-Page Highlighting & Local Storage
- **Synchronized In-Page Highlighting:** Uses Chrome's native **CSS Custom Highlight API** (`CSS.highlights` + `::highlight(...)`) to highlight the active sentence and paragraph directly on web articles and selected passages without mutating the page DOM, gently scrolling the page when needed (toggleable in Settings via **Highlight active text on web page**; gracefully falls back to Side-Panel-only highlighting on `<canvas>` Google Docs and Chrome's built-in PDF viewer).
- **Themes:** `System`, `Light`, and `Dark` themes with a 1-click header toggle (`Light`/`Dark`) and `T` shortcut.
- **Navigation:** Collapsible **Document Outline** drawer (`O`), click-or-Enter any paragraph/block to jump, inline active sentence highlighting, and smart auto-scroll that pauses when you manually scroll and offers a floating **Follow Reading** button.
- **Privacy:** All preferences, voice overrides, and speed settings are stored strictly locally in `chrome.storage.local` (`chrome_reader_settings_v1`). No data is sent to any external server.

---

## Quick Start (Local Build & Chrome Developer Mode Install)

### 1. Build the Unpacked Extension
Requires Node.js (v20+; tested on Node `v24.22.1`) and npm:

```bash
npm install
npm run build
```

This compiles TypeScript entrypoints with `esbuild` and copies static assets and dereferenced `pdfjs-dist` files into a clean, symlink-free `dist/` directory (verified automatically by `scripts/verify-dist.mjs`).

### 2. Load Unpacked in Chrome
1. Open `chrome://extensions` in Google Chrome.
2. Enable **Developer mode** (top-right toggle).
3. Click **Load unpacked**.
4. Select the **`dist/`** directory inside this repository (e.g., `/path/to/chrome-reader/dist` — **do not** select the repository root).
5. *(Optional)* Pin **Chrome Reader — Natural Read Aloud** to the Chrome toolbar for 1-click access.

### 3. Optional: Local `file://` PDFs
To extract PDFs directly from an active `file://` browser tab:
1. On `chrome://extensions`, click **Details** on **Chrome Reader — Natural Read Aloud**.
2. Enable **Allow access to file URLs**.

Alternatively, click **PDF / Paste** in the Side Panel and drag-and-drop any local `.pdf`, `.txt`, or `.md` file directly into the drop zone (no `file://` permission required).

---

## macOS Desktop App (No Extension Required)

Prefer a standalone desktop app in `/Applications` without installing a Chrome extension? Chrome Reader includes a self-contained native macOS `.app` (`WKWebView` + `AVSpeechSynthesizer` + JXA Cocoa host) that reuses the shared extraction, prosody, offline language detection, and voice mapping pipeline:

```bash
npm run package:macos   # Builds dist-desktop/Chrome Reader.app + release/Chrome-Reader-<version>-macos.zip and runs verify:macos
npm run test:desktop    # Runs the desktop unit & packaging test suite (tests/desktop/*.test.ts)
```

See [`docs/MACOS_APP.md`](docs/MACOS_APP.md) for transferring and installing `Chrome Reader.app` into `/Applications`, first-run Gatekeeper handling for unsigned builds, macOS permissions/capture workflows (local files, clipboard, Chrome/Safari active tab capture), and the Linux vs. macOS verification boundary matrix.

---

## Usage

- **Toolbar Icon / `Alt+Shift+R` (`Cmd+Shift+R` on Mac):** Opens the Side Panel and reads selected text (if highlighted) or the active page/PDF/Google Doc.
- **Header Toolbar:**
  - **Read Page** — Extracts the main article, PDF, or Google Doc from the active tab.
  - **Selection** — Reads currently highlighted text on the active tab.
  - **PDF / Paste** — Opens the inline dropzone/file chooser (`.pdf`, `.txt`, `.md`) and text/Markdown paste reader (**Read Pasted Text**).
  - **Outline** — Toggles the heading outline drawer to jump between sections.
  - **Settings** — Opens local settings for per-language voice overrides, theme, and behavior.
  - **Dark / Light** — Toggles Light and Dark themes immediately.
- **Right-Click Context Menus:**
  - `Read selected text aloud` (selection context — works even on PDF viewer selections)
  - `Read page aloud` (page/frame context)
  - `Open Chrome Reader Side Panel` (toolbar icon context)
- **Player Footer:**
  - `⏮` Previous Paragraph · `⏪` Previous Sentence · `▶ Play` / `⏸ Pause` / `▶ Resume` · `⏹` Stop · `⏩` Next Sentence · `⏭` Next Paragraph
  - Speed slider, `−` / `+` steppers (`0.10x` increments across `0.75x`–`2.50x`), and 1-click presets (`0.8x`, `1.0x`, `1.1x`, `1.25x`, `1.5x`, `2.0x`)

---

## Keyboard Shortcuts

### Global Chrome MV3 Commands
Customize anytime at `chrome://extensions/shortcuts`:

| Command | Windows / Linux | macOS | Action |
|---|---|---|---|
| `_execute_action` | `Alt+Shift+R` | `Command+Shift+R` | Open Side Panel and read active page or selection |
| `toggle-play-pause` | `Alt+Shift+P` | `Command+Shift+P` | Play or pause read-aloud playback |
| `next-chunk` | `Alt+Shift+Period` | `Command+Shift+Period` | Skip to next sentence |
| `prev-chunk` | `Alt+Shift+Comma` | `Command+Shift+Comma` | Skip to previous sentence |

### In-Panel Shortcuts (when Side Panel has focus)
Shortcuts are ignored while typing inside inputs, textareas, selects, or `[contenteditable]` fields (`Space` is also ignored when a button, link, or summary is focused):

| Key | Action |
|---|---|
| `Space` | Play / Pause / Resume |
| `ArrowLeft` or `J` | Previous sentence |
| `ArrowRight` or `L` | Next sentence |
| `Shift+ArrowLeft` or `[` | Previous paragraph |
| `Shift+ArrowRight` or `]` | Next paragraph |
| `ArrowUp`, `+`, or `=` | Increase speed (`+0.10x`, max `2.50x`) |
| `ArrowDown`, `-`, or `_` | Decrease speed (`-0.10x`, min `0.75x`) |
| `O` | Toggle Document Outline drawer |
| `T` | Toggle Light / Dark theme |
| `Escape` | Close open drawer (`Outline`, `Settings`, `PDF / Paste`), or Stop playback |
| `Enter` (on focused paragraph) | Jump playback to that block |

---

## Development & Testing Commands

| Command | Description |
|---|---|
| `npm run typecheck` | Run strict TypeScript typechecking (`tsc --noEmit`). |
| `npm run build` | Bundle `src/` entrypoints into `dist/`, copy dereferenced assets & `pdfjs-dist`, and run `verify-dist`. |
| `npm run verify:dist` | Verify zero symlinks, no `node_modules` in `dist/`, valid MV3 manifest (`description <= 132`, zero `host_permissions`), zero `chrome.tts` usage, strict CSP, and zero committed API keys/secrets. |
| `npm run test:unit` | Run unit tests (`tests/unit/*.test.ts`) via `tsx`. |
| `npm run test:acceptance` | Run acceptance tests (`tests/acceptance/*.test.ts`) via `tsx`. |
| `npm run test:e2e` | Run headless Chrome CDP MV3 end-to-end verification (`tests/e2e/run-e2e.mjs`). |
| `npm test` | Run `typecheck`, `build`, `verify:dist`, `test:unit`, and `test:e2e`. |

---

## Project Layout

```text
chrome-reader/
├── docs/
│   ├── CWS_AUTOMATION.md        # Chrome Web Store release automation guide
│   └── MACOS_APP.md             # Standalone macOS desktop app guide
├── scripts/
│   ├── build.mjs                # esbuild + dereferenced asset copy -> dist/
│   └── verify-dist.mjs          # Security, manifest, symlink, and secret verification
├── src/
│   ├── manifest.json            # MV3 manifest (no "tts", no "tabs", no host_permissions)
│   ├── shared/                  # Shared types, constants, base64, chrome.storage.local store
│   ├── extraction/              # Article, selection, Google Docs, PDF, paste & noise filters
│   ├── content/                 # IIFE extraction entrypoint injected via activeTab
│   ├── parsing/                 # Abbreviation-safe sentence splitter & prosody/SSML builder
│   ├── language/                # chrome.i18n.detectLanguage() & general BCP-47 voice mapper
│   ├── tts/                     # Web Speech driver and structure-aware SpeechEngine
│   ├── offscreen/               # MV3 offscreen AUDIO_PLAYBACK + PDF.js parsing host
│   ├── background/              # Service worker: commands, contextMenus, activeTab, rehydration
│   └── sidepanel/               # Side Panel HTML/CSS, state reducer, UI controller
└── tests/
    ├── fixtures/                # HTML & PDF test fixtures
    ├── unit/                    # Unit test suites
    └── acceptance/              # Acceptance test suites
```
