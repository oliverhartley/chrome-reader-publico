# Chrome Web Store Release Automation

This guide documents the repeatable release workflow for **Chrome Reader — Natural Read Aloud** (Extension ID configured via `CWS_EXTENSION_ID`), including automated packaging, store screenshot generation, Chrome Web Store Publish API v1.1 integration, and the exact boundary between automated API calls and manual Developer Console steps.

---

## 1. Automated vs. Manual Boundary

The Chrome Web Store Publish API v1.1 only manages **package binaries and publish state**. Store listing copy, graphics, and privacy disclosures remain managed through the [Chrome Web Store Developer Console](https://chrome.google.com/webstore/devconsole).

| Task | Automated via CLI (`npm run publish:cws` / `release:cws`)? | Where It Happens |
|---|---|---|
| Typecheck, build, security check (`verify:dist`), ZIP packaging | ✅ Yes | Local workspace (`dist/`, `release/chrome-reader-v<version>.zip`) |
| Render store screenshots & small promo tile PNGs | ✅ Yes (`npm run assets:cws`) | Local workspace (`release/*.png`) |
| Check draft / review status | ✅ Yes (`--status`) | CWS Publish API v1.1 (`GET .../items/{id}?projection=DRAFT`) |
| Upload extension ZIP to Draft | ✅ Yes (`--upload`) | CWS Publish API v1.1 (`PUT .../upload/chromewebstore/v1.1/items/{id}`) |
| Publish / submit draft (`default` or `trustedTesters`, staged rollout) | ✅ Yes (`--publish`) | CWS Publish API v1.1 (`POST .../items/{id}/publish`) |
| Update **Store listing** text (Detailed Description, Short Description, Category, Support) | ❌ No | CWS Developer Console (copy from [`CHROMEWEBSTORE.md`](../CHROMEWEBSTORE.md)) |
| Upload/replace **Screenshots** (`1280×800`), **Small Promo Tile** (`440×280`), **Icon** (`128×128`) | ❌ No | CWS Developer Console (upload from `release/`) |
| Update **Privacy practices** & visibility (`Public` / `Unlisted`) | ❌ No | CWS Developer Console |

---

## 2. Repeatable Release Commands

### End-to-End Release Pipeline (`npm run release:cws`)

Runs the full release sequence in order:
1. `npm run typecheck`
2. `npm run build`
3. `npm run verify:dist`
4. `npm run package:cws` (creates `release/chrome-reader-v<version>.zip` matching `package.json` / `src/manifest.json`)
5. `node scripts/capture-cws-assets.mjs` (unless `--skip-assets` is passed)
6. `node scripts/publish-cws.mjs` (defaults to `--dry-run` unless `--upload` or `--publish` is explicitly passed)

```bash
# Safe default: build, verify, package ZIP, regenerate PNGs, and run --dry-run checks
npm run release:cws

# Skip regenerating PNG screenshots/promo tile
npm run release:cws -- --skip-assets

# Build, package, and upload Draft ZIP to CWS (requires .env.cws)
npm run release:cws -- --upload

# Build, package, upload Draft ZIP, and publish immediately
npm run release:cws -- --upload --publish
```

### Regenerate CWS Visual Assets (`npm run assets:cws`)

```bash
npm run build && npm run assets:cws
```

Reads version metadata dynamically from `dist/manifest.json` and writes CWS-compliant PNGs into `release/`:
- `release/screenshot-1-light-1280x800.png` (`1280×800`, RGB PNG, no alpha)
- `release/screenshot-2-dark-1280x800.png` (`1280×800`, RGB PNG, no alpha)
- `release/promo-small-440x280.png` (`440×280`, RGB PNG, no alpha)

### Publish CLI (`npm run publish:cws`)

`scripts/publish-cws.mjs` is a zero-dependency Node.js ESM script using built-in `fetch`. It reads credentials from `.env.cws` (if present in the workspace root) and `process.env`, and never prints secret values.

```bash
# Show all CLI flags and usage
npm run publish:cws -- --help

# Print step-by-step Google Cloud OAuth setup instructions
npm run publish:cws -- --setup-guide

# Validate release ZIP, PNG assets, and env var presence without network calls
npm run publish:cws -- --dry-run

# Query current Draft/item status from CWS API
npm run publish:cws -- --status

# Upload release/chrome-reader-v<version>.zip (or custom --zip=<path>) to Draft
npm run publish:cws -- --upload
npm run publish:cws -- --upload --zip=release/chrome-reader-v1.1.1.zip

# Publish the current Draft (default target or trustedTesters, optional rollout %)
npm run publish:cws -- --publish
npm run publish:cws -- --publish --target=trustedTesters
npm run publish:cws -- --publish --target=default --deploy-percentage=25
```

---

## 3. One-Time Google Cloud OAuth Setup (`.env.cws`)

1. Copy the template file to `.env.cws` in the repository root:
   ```bash
   cp .env.cws.example .env.cws
   ```
   > `.env*` is already listed in `.gitignore`. Never commit `.env.cws`, client secrets, or refresh tokens.

2. In [Google Cloud Console](https://console.cloud.google.com/):
   - Create or select a Google Cloud project.
   - Enable the **Chrome Web Store API** (`chromewebstore.googleapis.com`).
   - Configure the **OAuth consent screen** (if External in Testing mode, add your CWS publisher Google account as a test user).
   - Under **APIs & Services → Credentials**, create an **OAuth 2.0 Client ID** (Desktop app, or Web application if using Google OAuth 2.0 Playground with `https://developers.google.com/oauthplayground` as an authorized redirect URI).
   - Copy the **Client ID** and **Client Secret** into `CWS_CLIENT_ID` and `CWS_CLIENT_SECRET` in `.env.cws`.

3. Obtain an offline OAuth2 refresh token (`CWS_REFRESH_TOKEN`) for scope:
   ```text
   https://www.googleapis.com/auth/chromewebstore
   ```
   - Authorize with `access_type=offline` and `prompt=consent` using your publisher Google account (for example via OAuth 2.0 Playground with your own Client ID/Secret, or a local loopback code exchange against `https://oauth2.googleapis.com/token`).
   - Save the resulting refresh token into `CWS_REFRESH_TOKEN` in `.env.cws`:
     ```dotenv
     CWS_EXTENSION_ID=your-extension-id-here
     CWS_CLIENT_ID=your-client-id.apps.googleusercontent.com
     CWS_CLIENT_SECRET=your-client-secret
     CWS_REFRESH_TOKEN=your-refresh-token
     ```

4. Verify your local configuration safely:
   ```bash
   npm run publish:cws -- --dry-run
   npm run publish:cws -- --status
   ```
   You can also print the inline guide anytime via:
   ```bash
   npm run publish:cws -- --setup-guide
   ```

---

## 4. Standard Release Checklist

1. Bump `"version"` in `src/manifest.json` and `package.json`, and update [`CHROMEWEBSTORE.md`](../CHROMEWEBSTORE.md) (`What's New`, `Version History`, and `Privacy Policy` date if changed).
2. Run `npm run release:cws` to verify TypeScript, build `dist/`, run `verify:dist`, package `release/chrome-reader-v<version>.zip`, regenerate PNG assets, and dry-run the publish check.
3. Run `npm test` to confirm unit and E2E tests pass.
4. Upload the new Draft ZIP with `npm run publish:cws -- --upload` (or manually in CWS Developer Console).
5. Open the [Chrome Web Store Developer Console](https://chrome.google.com/webstore/devconsole) for your extension (`CWS_EXTENSION_ID`) to update any changed Store Listing text, screenshots/promo tile from `release/`, and Privacy practices.
6. Submit for review via `npm run publish:cws -- --publish` or **Save draft** → **Submit for review** in the Developer Console.
