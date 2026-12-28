# Chrome Web Store Listing — Chrome Reader — Natural Read Aloud

> Last Updated: 2026-12-14  
> Extension ID: `<YOUR_EXTENSION_ID>`  
> Current Status: **Draft `1.1.1`** (`release/chrome-reader-v1.1.1.zip`) is **already uploaded** over live **v1.1.0** (`Visibility: Public`).

Use this document to copy-paste the store listing fields into the [Chrome Web Store Developer Console](https://chrome.google.com/webstore/devconsole) for your extension (`<YOUR_EXTENSION_ID>`). Because Draft `1.1.1` is already uploaded over live `1.1.0`, the immediate steps are pasting the updated **Detailed Description**, uploading the refreshed PNGs from `release/`, and clicking **Save draft** → **Submit for review**.

For future releases, use `npm run release:cws` and see [`docs/CWS_AUTOMATION.md`](docs/CWS_AUTOMATION.md).

---

## Store Listing

**Extension Name** `[REQUIRED]`
```text
Chrome Reader — Natural Read Aloud
```

**Short Description** `[REQUIRED]` *(115 / 132 characters max — matches `src/manifest.json` & `dist/manifest.json`)*
```text
Structure-aware read-aloud Side Panel for articles, selections, PDFs, and Google Docs with auto language detection.
```

**Detailed Description** `[REQUIRED]` *(Plain text — copy verbatim into CWS Developer Console)*
```text
Turn any web article, highlighted passage, PDF, Google Doc, or pasted note into natural spoken audio with pacing that respects document structure.

WHAT'S NEW IN VERSION 1.1.1
• Smarter heading and stop cadence — Improved heading detection and natural pauses on Articulate Rise courses, ARIA headings, bold lead-ins, and open Shadow DOM pages.
• Better embedded frame reading — Improved content and selection extraction across embedded iframes.
• Faster selection access — Placed "Read selected text aloud" first in the right-click context menu.

FEATURES
• Structure-aware narration — Adds natural pauses after headings, paragraphs, sentences, blockquotes, and list items instead of rushing through a flat stream of text.
• Clean article reading — Filters out navigation menus, repetitive page chrome, footnote brackets, raw URLs, and code blocks so you only hear the real content.
• Automatic language detection — Detects page and paragraph languages automatically and picks an appropriate built-in voice without manual switching.
• Read anything — Open the Side Panel to read full web articles and Google Docs, right-click or select a passage (including inside embedded frames and text fields), drop local PDF/TXT/Markdown files, or paste text directly.
• Interactive Side Panel & In-Page Highlighting — Follow along with synchronized sentence-by-sentence highlighting both inside the Side Panel and directly on the active web page without altering page layout, click any sentence to jump straight there, or navigate headings via the Document Outline.
• Fine-grained speed controls — Step playback smoothly from 0.75x to 2.50x in 0.10x increments or tap presets including 0.8x, 1.0x, 1.1x, 1.25x, 1.5x, and 2.0x.
• Built-in themes & keyboard shortcuts — Switch between Light, Dark, and System themes, and control playback with customizable keyboard shortcuts.

HOW TO USE
1. Click the Chrome Reader icon in the browser toolbar (or press Alt+Shift+R / Command+Shift+R) to open the Side Panel.
2. Click Read Page to narrate the current article, PDF, or Google Doc, highlight text and click Selection (or right-click "Read selected text aloud"), or drop a PDF / paste text in the PDF / Paste tab.
3. Click Play and adjust your playback speed or preferred voices per language in Settings.

PRIVACY
All text extraction, language detection, and speech synthesis happen locally in your browser. Reading preferences are saved only on your device and are never transmitted to any external server.

PERMISSIONS
• Active tab & scripting — Only reads content from the current tab when you explicitly click the toolbar icon, Read Page, Selection, or a right-click menu action.
• Context menus & side panel — Adds convenient right-click "Read selected text aloud" / "Read page aloud" menu items and hosts the dedicated reading panel.
• Local storage — Saves your preferred theme, reading speed, auto-scroll, in-page highlighting, and per-language voice overrides locally on your device.

SUPPORT
Questions, bugs, or feedback: oliver.hartley@gmail.com

PREVIOUS RELEASE (VERSION 1.1.0)
• Added synchronized in-page sentence and paragraph highlighting with gentle page auto-scroll and a Settings toggle ("Highlight active text on web page") without altering page layout or styling, plus expanded text selection support across embedded frames and editable fields.
```

**Category** `[REQUIRED]`
- Primary: `Accessibility` *(Alternate: `Productivity`)*

**Single Purpose** `[REQUIRED]`
```text
Reads web articles, selected text, PDFs, and pasted documents aloud in Chrome's Side Panel with natural punctuation pauses and automatic language detection.
```

**Primary Language** `[REQUIRED]`
- `English`

---

## Graphics & Assets

| Asset | Dimensions / Format | Status | File Path | Notes |
|---|---|---|---|---|
| Store Icon `[REQUIRED]` | 128×128 RGBA PNG | ✅ Ready | `release/icon-128.png` | Crisp extension icon |
| Screenshot 1 `[REQUIRED]` | 1280×800 RGB PNG (no alpha) | ✅ Ready | `release/screenshot-1-light-1280x800.png` | Web article + Light Side Panel at `1.10x` speed showing synchronized in-page and Side Panel sentence highlighting |
| Screenshot 2 `[RECOMMENDED]` | 1280×800 RGB PNG (no alpha) | ✅ Ready | `release/screenshot-2-dark-1280x800.png` | Dark mode Side Panel with Document Outline, speed presets, and synchronized in-page sentence highlighting |
| Small Promo Tile `[RECOMMENDED]` | 440×280 RGB PNG (no alpha) | ✅ Ready | `release/promo-small-440x280.png` | Dark slate/blue promotional tile with icon and feature badges (`Side Panel`, `In-Page Highlight`, `Auto Language`, `PDF & Articles`) |

---

## Permissions Justification

> Copy the justification text for each permission into the **Privacy practices** tab in the CWS Developer Console. `host_permissions` is intentionally omitted (`None`).

| Permission | Type | Justification (Copy to CWS Dashboard) |
|---|---|---|
| `activeTab` | `permissions` | Grants temporary read access solely to the currently active browser tab at the moment the user clicks the extension icon, clicks Read Page / Selection in the Side Panel, or triggers a Chrome Reader context menu item. Used instead of persistent `<all_urls>` host permissions. |
| `scripting` | `permissions` | Injects the on-demand content extraction script and non-destructive CSS Custom Highlight stylesheet into the user-requested active tab (including child frames when reading selected text, granted via `activeTab`) to extract structured article headings, paragraphs, selected text ranges, or PDF bytes and highlight the active sentence on the page during narration. Never runs automatically in the background. |
| `storage` | `permissions` | Stores user preferences (playback speed, Light/Dark/System theme, auto-scroll toggle, in-page highlight toggle, per-paragraph language detection toggle, and per-language voice choices) locally via `chrome.storage.local`, plus temporary playback session state via `chrome.storage.session`. No data is synced off-device. |
| `sidePanel` | `permissions` | Hosts the persistent Chrome Side Panel user interface displaying the extracted document, sentence-level reading highlight, document outline, PDF/paste input drawer, voice settings, and playback transport controls. |
| `offscreen` | `permissions` | Hosts a dedicated hidden extension document to keep built-in `window.speechSynthesis` narration and local PDF text extraction responsive across MV3 service worker idle cycles without blocking the visible Side Panel UI. |
| `contextMenus` | `permissions` | Registers three right-click context menu shortcuts ("Read selected text aloud", "Read page aloud", and "Open Chrome Reader Side Panel") so users can launch narration directly from any page or text selection. |
| *(None)* | `host_permissions` | None requested. The extension declares zero persistent `host_permissions` or `optional_host_permissions`. |

---

## Privacy & Data Use

### Data Collection

**Does the extension collect user data?** **No**

* All page extraction, PDF parsing, language detection (`chrome.i18n.detectLanguage`), and speech playback (`window.speechSynthesis`) execute locally on the user's device.
* User preferences are saved strictly on-device (`chrome.storage.local`, never `chrome.storage.sync`).
* No external network requests, telemetry, analytics, or third-party data transmissions occur anywhere in the extension.

| Data Type | Collected? | Transmitted Off-Device? | Purpose | Shared with Third Parties? |
|---|---|---|---|---|
| Personally identifiable info | No | No | — | No |
| Health info | No | No | — | No |
| Financial info | No | No | — | No |
| Authentication info | No | No | — | No |
| Personal communications | No | No | — | No |
| Location | No | No | — | No |
| Web history | No | No | — | No |
| User activity | No | No | — | No |
| Website content | No (processed strictly on-device on user action; never collected or transmitted) | No | Read-aloud narration in Side Panel | No |

### Data Use Certification

- [x] I do not sell or transfer user data to third parties, outside of the approved use cases
- [x] I do not use or transfer user data for purposes that are unrelated to my item's single purpose
- [x] I do not use or transfer user data to determine creditworthiness or for lending purposes

### Minimal Privacy Policy *(For CWS Privacy Policy Field, if Requested)*

*(Host as a public Notion/GitHub/Google Sites page if the CWS dashboard requires a live URL.)*

```text
Privacy Policy for Chrome Reader — Natural Read Aloud

Last updated: December 14, 2026

Chrome Reader — Natural Read Aloud does not collect, store on external servers, or transmit any personal data, browsing history, or website content off your device.

All article and PDF text extraction, language detection, and speech synthesis occur locally inside your browser when you explicitly trigger reading. Your preferences (reading speed, theme, auto-scroll, in-page highlighting, and voice selections) are stored only locally on your device using browser local storage and are never synced or shared with any third party.

This extension does not use cookies, analytics, telemetry, or remote third-party services.

Questions: oliver.hartley@gmail.com
```

---

## Distribution

* **Visibility:** `Public`
* **Regions:** All regions

---

## Developer Info

* **Publisher Name:** `oliver.hartley@gmail.com`
* **Contact Email:** `oliver.hartley@gmail.com`
* **Support Email:** `oliver.hartley@gmail.com`

---

## Version History

| Version | Date | Changes | Status |
|---|---|---|---|
| `1.1.1` | `2026-12-14` | Improved heading detection and natural stop cadence on Articulate Rise, ARIA headings, bold lead-ins, and open Shadow DOM pages; improved embedded frame reading; and put "Read selected text aloud" first in the right-click menu. | Draft Uploaded |
| `1.1.0` | `2026-12-10` | Added synchronized, non-destructive in-page text highlighting (`::highlight`), gentle page auto-scroll, Settings toggle (`Highlight active text on web page`), and expanded selection extraction across embedded frames, editable text fields, and open Shadow DOM. | Live |
| `1.0.0` | `2026-12-09` | Initial release with Side Panel reader, structure-aware pauses, PDF/paste support, automatic language detection, `1.1x` speed preset, and built-in browser speech. | Archived |

---

## Publishing This Update (v1.1.0 → v1.1.1)

Draft **`1.1.1`** (**`release/chrome-reader-v1.1.1.zip`**) is **already uploaded** over live **`1.1.0`** under Extension ID **`<YOUR_EXTENSION_ID>`**.

### Immediate Steps
1. Open your extension (`<YOUR_EXTENSION_ID>`, **Chrome Reader — Natural Read Aloud**) in the [Chrome Web Store Developer Console](https://chrome.google.com/webstore/devconsole).
2. Go to **Store listing** → paste the updated **Detailed Description** above and upload the refreshed PNGs from `release/` (**`release/screenshot-1-light-1280x800.png`**, **`release/screenshot-2-dark-1280x800.png`**, and **`release/promo-small-440x280.png`**).
3. *(Optional quick check)* Confirm **Package** shows Draft `1.1.1` with unchanged permissions, and **Privacy practices** matches the justifications and Privacy Policy (`Last updated: December 14, 2026`) above.
4. Click **Save draft** → **Submit for review**. Existing users will auto-update once CWS review completes.

### Future Updates (Automated Pipeline)
For subsequent releases, run `npm run release:cws` to typecheck, build, verify, package, regenerate CWS PNGs, and run/upload via the Chrome Web Store Publish API v1.1. See [`docs/CWS_AUTOMATION.md`](docs/CWS_AUTOMATION.md) for setup and CLI usage.

---

## Review Notes & Known Limitations

* **Enterprise Policy Restrictions:** Managed Chrome browsers may restrict extensions from scripting certain protected hosts. Standard websites, PDFs, and the built-in **PDF / Paste** drawer continue to work without extra permissions, and the Side Panel shows a clear guidance card if a restricted host is encountered.
* **CWS ZIP Hygiene:** Upload **`release/chrome-reader-v1.1.1.zip`** directly (not the root workspace directory). `manifest.json` sits at the root of the ZIP and contains no `"key"` and no `host_permissions`.
