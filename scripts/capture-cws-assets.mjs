import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const DIST_DIR = path.join(ROOT_DIR, 'dist');
const RELEASE_DIR = path.join(ROOT_DIR, 'release');
const CHROME_PATH = '/usr/bin/google-chrome';

const MOCK_WEB_SPEECH_SCRIPT = `(() => {
  if (!location.href.endsWith('/offscreen/offscreen.html')) return;
  if (globalThis.__crMockWebSpeechInstalled) return;
  globalThis.__crMockWebSpeechInstalled = true;
  globalThis.__mockSpokenTexts = [];
  let activeTimer = null;
  let activeUtt = null;
  const voices = [
    { voiceURI: 'Google US English', name: 'Google US English', lang: 'en-US', localService: true, default: true },
    { voiceURI: 'Google español', name: 'Google español', lang: 'es-ES', localService: true, default: false },
    { voiceURI: 'Google français', name: 'Google français', lang: 'fr-FR', localService: true, default: false },
  ];
  class MockUtterance {
    constructor(text = '') {
      this.text = String(text);
      this.lang = 'en-US';
      this.voice = null;
      this.rate = 1;
      this.pitch = 1;
      this.onend = null;
      this.onerror = null;
    }
  }
  const synth = {
    speaking: false,
    pending: false,
    paused: false,
    getVoices() {
      return voices;
    },
    addEventListener() {},
    removeEventListener() {},
    onvoiceschanged: null,
    speak(utt) {
      if (activeTimer !== null) {
        clearTimeout(activeTimer);
        activeTimer = null;
      }
      activeUtt = utt;
      synth.speaking = true;
      globalThis.__mockSpokenTexts.push(utt.text);
      activeTimer = setTimeout(() => {
        if (activeUtt === utt) {
          activeTimer = null;
          activeUtt = null;
          synth.speaking = false;
          utt.onend?.({});
        }
      }, 60000);
    },
    cancel() {
      if (activeTimer !== null) {
        clearTimeout(activeTimer);
        activeTimer = null;
      }
      const cur = activeUtt;
      activeUtt = null;
      synth.speaking = false;
      cur?.onerror?.({ error: 'canceled' });
    },
  };
  Object.defineProperty(globalThis, 'SpeechSynthesisUtterance', {
    configurable: true,
    writable: true,
    value: MockUtterance,
  });
  let replaced = false;
  try {
    Object.defineProperty(globalThis, 'speechSynthesis', {
      configurable: true,
      get: () => synth,
    });
    replaced = globalThis.speechSynthesis === synth;
  } catch {}
  if (!replaced && typeof globalThis.SpeechSynthesis !== 'undefined') {
    const proto = globalThis.SpeechSynthesis.prototype;
    proto.getVoices = () => voices;
    proto.speak = (utt) => synth.speak(utt);
    proto.cancel = () => synth.cancel();
    proto.addEventListener = () => {};
    proto.removeEventListener = () => {};
    try {
      Object.defineProperty(proto, 'speaking', { configurable: true, get: () => synth.speaking });
      Object.defineProperty(proto, 'pending', { configurable: true, get: () => synth.pending });
      Object.defineProperty(proto, 'paused', { configurable: true, get: () => synth.paused });
    } catch {}
  }
})();`;

const ARTICLE_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Designing Structure-Aware Reading for the Modern Web</title>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: 'Georgia', 'Times New Roman', serif;
      background: #fafafa;
      color: #1f2328;
      line-height: 1.72;
    }
    .top-bar {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      background: #ffffff;
      border-bottom: 1px solid #e5e7eb;
      padding: 14px 44px;
      display: flex;
      align-items: center;
      justify-content: space-between;
    }
    .pub-brand {
      font-size: 14px;
      font-weight: 700;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: #1a73e8;
    }
    .pub-meta {
      font-size: 12px;
      color: #5f6368;
    }
    main {
      max-width: 720px;
      margin: 0 auto;
      padding: 36px 44px 64px;
      background: #ffffff;
      min-height: calc(100vh - 49px);
    }
    .kicker {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      font-size: 12px;
      font-weight: 700;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      color: #1a73e8;
      margin-bottom: 10px;
    }
    h1 {
      font-size: 32px;
      line-height: 1.22;
      margin: 0 0 12px 0;
      color: #111827;
      font-weight: 700;
    }
    .byline {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      font-size: 13px;
      color: #5f6368;
      margin: 0 0 24px 0;
      padding-bottom: 16px;
      border-bottom: 1px solid #eef0f3;
    }
    p {
      font-size: 17px;
      margin: 0 0 16px 0;
      color: #272b30;
    }
    h2 {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      font-size: 20px;
      line-height: 1.35;
      margin: 28px 0 10px 0;
      color: #111827;
    }
    blockquote {
      margin: 20px 0;
      padding: 14px 20px;
      border-left: 4px solid #1a73e8;
      background: #f3f7fe;
      border-radius: 0 8px 8px 0;
      font-style: italic;
      color: #1e3a5f;
    }
    ul {
      padding-left: 22px;
      margin: 10px 0 18px 0;
    }
    li {
      font-size: 16.5px;
      margin-bottom: 8px;
    }
  </style>
</head>
<body>
  <div class="top-bar">
    <span class="pub-brand">The Everyday Reader</span>
    <span class="pub-meta">Accessibility &amp; Focus · 4 min read</span>
  </div>
  <main>
    <article>
      <div class="kicker">Digital Typography &amp; Audio</div>
      <h1>Designing Structure-Aware Reading for the Modern Web</h1>
      <p class="byline">By Dr. Clara Lin · Updated December 2026</p>

      <p>Good audio narration does more than read words sequentially. When a listener hears a clear pause after headings, sentences, and list items, complex technical writing becomes effortless to follow.</p>

      <h2>Why Punctuation Pauses Matter</h2>
      <p>Traditional screen tools often flatten paragraphs into a continuous stream, racing straight from a section title into the next sentence. Thoughtful cadence restores the natural rhythm intended by the author.</p>

      <blockquote>Clear structure helps readers retain key ideas whether they are scanning visually or listening at 1.1x speed.</blockquote>

      <h2>Multilingual Articles and Clean Delivery</h2>
      <p>Modern teams frequently move between English documentation, Spanish briefings, and PDF reports within the same afternoon. Automatic language detection keeps pronunciation natural without manual switching.</p>

      <ul>
        <li>Headings announce topic transitions with deliberate phrasing.</li>
        <li>Code blocks and citation clutter stay out of the spoken stream.</li>
        <li>Fine-grained speed steps let you tune comfort from 0.75x to 2.50x.</li>
      </ul>
    </article>
  </main>
</body>
</html>`;

function readDistManifest() {
  const manifestPath = path.join(DIST_DIR, 'manifest.json');
  assert.ok(fs.existsSync(manifestPath), 'dist/manifest.json missing — run npm run build first');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.ok(
    typeof manifest.version === 'string' && manifest.version.trim().length > 0,
    'dist/manifest.json missing valid version',
  );
  return manifest;
}

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function buildPromoHtml(iconBase64, manifest) {
  const version = escapeHtml(manifest.version);
  return `<!doctype html>
<html lang="en" data-extension-version="${version}">
<head>
  <meta charset="utf-8" />
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      width: 440px;
      height: 280px;
      overflow: hidden;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      background: linear-gradient(135deg, #0f172a 0%, #172554 52%, #1d4ed8 100%);
      color: #ffffff;
      display: flex;
      flex-direction: column;
      justify-content: center;
      padding: 28px 24px;
      position: relative;
    }
    .glow {
      position: absolute;
      right: -45px;
      top: -45px;
      width: 210px;
      height: 210px;
      border-radius: 50%;
      background: radial-gradient(circle, rgba(96, 165, 250, 0.32) 0%, rgba(96, 165, 250, 0) 70%);
    }
    .header-row {
      display: flex;
      align-items: center;
      gap: 16px;
      margin-bottom: 18px;
      position: relative;
      z-index: 1;
    }
    .icon-wrap {
      width: 68px;
      height: 68px;
      border-radius: 16px;
      background: rgba(255, 255, 255, 0.96);
      display: flex;
      align-items: center;
      justify-content: center;
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.28);
      flex-shrink: 0;
    }
    .icon-wrap img {
      width: 52px;
      height: 52px;
      display: block;
    }
    .title {
      font-size: 26px;
      font-weight: 700;
      letter-spacing: -0.02em;
      line-height: 1.15;
    }
    .subtitle {
      margin-top: 5px;
      font-size: 14px;
      color: #bfdbfe;
      font-weight: 500;
    }
    .tagline {
      font-size: 13.5px;
      line-height: 1.48;
      color: #e2e8f0;
      margin-bottom: 18px;
      position: relative;
      z-index: 1;
    }
    .pills {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      position: relative;
      z-index: 1;
    }
    .pill {
      padding: 5px 8.5px;
      border-radius: 999px;
      font-size: 10.75px;
      font-weight: 600;
      background: rgba(255, 255, 255, 0.14);
      border: 1px solid rgba(255, 255, 255, 0.22);
      color: #f8fafc;
      white-space: nowrap;
    }
  </style>
</head>
<body>
  <div class="glow"></div>
  <div class="header-row">
    <div class="icon-wrap">
      <img src="data:image/png;base64,${iconBase64}" alt="Chrome Reader icon" />
    </div>
    <div>
      <div class="title">Chrome Reader</div>
      <div class="subtitle">Natural Structure-Aware Read Aloud</div>
    </div>
  </div>
  <p class="tagline">Listen to web articles, highlighted text, PDFs, and notes in Chrome's Side Panel with crisp pacing and automatic language detection.</p>
  <div class="pills">
    <span class="pill">Side Panel</span>
    <span class="pill">In-Page Highlight</span>
    <span class="pill">Auto Language</span>
    <span class="pill">PDF &amp; Articles</span>
  </div>
</body>
</html>`;
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
  }

  async connect() {
    await new Promise((resolve, reject) => {
      const onOpen = () => {
        cleanup();
        resolve();
      };
      const onErr = (err) => {
        cleanup();
        reject(new Error(`WebSocket connection failed: ${err?.message ?? String(err)}`));
      };
      const cleanup = () => {
        this.ws.removeEventListener('open', onOpen);
        this.ws.removeEventListener('error', onErr);
      };
      this.ws.addEventListener('open', onOpen);
      this.ws.addEventListener('error', onErr);
    });

    this.ws.addEventListener('message', (event) => {
      const msg = JSON.parse(String(event.data));
      if (typeof msg.id === 'number') {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        if (msg.error) {
          entry.reject(
            new Error(`CDP ${entry.method} failed: ${msg.error.message} (${msg.error.code})`),
          );
        } else {
          entry.resolve(msg.result ?? {});
        }
        return;
      }
      if (msg.method) {
        const set = this.listeners.get(msg.method);
        if (set) {
          for (const fn of [...set]) {
            fn(msg.params ?? {}, msg.sessionId ?? null);
          }
        }
      }
    });
  }

  on(method, fn) {
    let set = this.listeners.get(method);
    if (!set) {
      set = new Set();
      this.listeners.set(method, set);
    }
    set.add(fn);
    return () => set.delete(fn);
  }

  send(method, params = {}, sessionId = undefined) {
    const id = this.nextId;
    this.nextId += 1;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP timeout waiting for ${method}`));
        }
      }, 45_000);
      this.pending.set(id, {
        method,
        resolve: (res) => {
          clearTimeout(timer);
          resolve(res);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.ws.send(JSON.stringify(payload));
    });
  }

  async evaluate(expression, sessionId) {
    const res = await this.send(
      'Runtime.evaluate',
      {
        expression,
        awaitPromise: true,
        returnByValue: true,
      },
      sessionId,
    );
    if (res.exceptionDetails) {
      throw new Error(
        `Runtime.evaluate exception: ${res.exceptionDetails.text ?? JSON.stringify(res.exceptionDetails)}`,
      );
    }
    return res.result?.value;
  }

  close() {
    try {
      this.ws.close();
    } catch {}
  }
}

async function waitFor(fn, label, timeoutMs = 30_000, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const val = await fn();
      if (val) return val;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(
    `Timed out waiting for ${label}${lastErr ? ` (last error: ${lastErr.message})` : ''}`,
  );
}

async function startAssetServer(promoHtml) {
  const server = http.createServer((req, res) => {
    const urlPath = (req.url ?? '/').split('?')[0];
    if (urlPath === '/article.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(ARTICLE_HTML);
      return;
    }
    if (urlPath === '/promo.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(promoHtml);
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return { server, baseUrl: `http://127.0.0.1:${address.port}` };
}

async function launchChrome(userDataDir) {
  const args = [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--password-store=basic',
    '--disable-sync',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--disable-component-extensions-with-background-pages',
    '--disable-background-networking',
    '--disable-component-update',
    '--proxy-server=direct://',
    '--proxy-bypass-list=*',
    '--remote-debugging-port=0',
    '--enable-unsafe-extension-debugging',
    `--user-data-dir=${userDataDir}`,
    'about:blank',
  ];

  const spawnEnv = { ...process.env };
  delete spawnEnv.DBUS_SESSION_BUS_ADDRESS;

  const proc = spawn(CHROME_PATH, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: spawnEnv,
  });

  let stderrBuf = '';
  const wsUrl = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for Chrome DevTools WS URL.\n${stderrBuf}`));
    }, 15_000);
    const onData = (chunk) => {
      stderrBuf += chunk.toString();
      const match = stderrBuf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match) {
        clearTimeout(timer);
        proc.stderr.off('data', onData);
        resolve(match[1]);
      }
    };
    proc.stderr.on('data', onData);
    proc.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited prematurely (${code}).\n${stderrBuf}`));
    });
  });

  return { proc, wsUrl };
}

async function capturePng(cdp, sessionId, width, height, outPath) {
  await cdp.send(
    'Emulation.setDeviceMetricsOverride',
    {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    },
    sessionId,
  );
  await new Promise((r) => setTimeout(r, 150));
  const { data } = await cdp.send(
    'Page.captureScreenshot',
    {
      format: 'png',
      fromSurface: true,
    },
    sessionId,
  );
  fs.writeFileSync(outPath, Buffer.from(data, 'base64'));
}

async function main() {
  assert.ok(fs.existsSync(DIST_DIR), 'dist/ missing — run npm run build first');
  assert.ok(fs.existsSync(CHROME_PATH), `Chrome binary missing at ${CHROME_PATH}`);

  const manifest = readDistManifest();
  console.log(`Capturing CWS assets for ${manifest.name} v${manifest.version}...`);

  const iconPath = path.join(DIST_DIR, 'icons', 'icon-128.png');
  assert.ok(fs.existsSync(iconPath), 'dist/icons/icon-128.png missing');
  const promoHtml = buildPromoHtml(fs.readFileSync(iconPath).toString('base64'), manifest);

  fs.mkdirSync(RELEASE_DIR, { recursive: true });
  const tempWorkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chrome-reader-cws-assets-'));
  const userDataDir = path.join(tempWorkDir, 'chrome-profile');
  fs.mkdirSync(userDataDir, { recursive: true });

  const { server, baseUrl } = await startAssetServer(promoHtml);
  let chromeProc = null;
  let cdp = null;

  try {
    const launched = await launchChrome(userDataDir);
    chromeProc = launched.proc;
    cdp = new CdpClient(launched.wsUrl);
    await cdp.connect();

    const targets = new Map();
    const sessionsByTargetId = new Map();

    cdp.on('Target.targetCreated', ({ targetInfo }) => {
      targets.set(targetInfo.targetId, {
        ...targetInfo,
        sessionId: sessionsByTargetId.get(targetInfo.targetId),
      });
    });
    cdp.on('Target.targetInfoChanged', ({ targetInfo }) => {
      targets.set(targetInfo.targetId, {
        ...targetInfo,
        sessionId: sessionsByTargetId.get(targetInfo.targetId),
      });
    });
    cdp.on('Target.attachedToTarget', ({ sessionId, targetInfo }) => {
      sessionsByTargetId.set(targetInfo.targetId, sessionId);
      targets.set(targetInfo.targetId, { ...targetInfo, sessionId });
      void (async () => {
        await cdp.send('Runtime.enable', {}, sessionId).catch(() => {});
        if (targetInfo?.type !== 'browser_ui' && targetInfo?.type !== 'service_worker') {
          await cdp.send('Page.enable', {}, sessionId).catch(() => {});
          await cdp
            .send(
              'Page.addScriptToEvaluateOnNewDocument',
              { source: MOCK_WEB_SPEECH_SCRIPT },
              sessionId,
            )
            .catch(() => {});
        }
        if (targetInfo?.url?.endsWith('/offscreen/offscreen.html')) {
          await cdp
            .send('Runtime.evaluate', { expression: MOCK_WEB_SPEECH_SCRIPT }, sessionId)
            .catch(() => {});
        }
        await cdp.send('Runtime.runIfWaitingForDebugger', {}, sessionId).catch(() => {});
      })();
    });

    await cdp.send('Target.setDiscoverTargets', { discover: true });
    await cdp.send('Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: true,
      flatten: true,
    });

    const { id: extId } = await cdp.send('Extensions.loadUnpacked', { path: DIST_DIR });
    assert.ok(extId, 'Expected non-empty extension ID');

    const swTarget = await waitFor(
      () =>
        [...targets.values()].find(
          (t) =>
            t.type === 'service_worker' &&
            t.url === `chrome-extension://${extId}/background/service-worker.js` &&
            sessionsByTargetId.has(t.targetId),
        ),
      'service worker target',
    );
    const swSessionId = sessionsByTargetId.get(swTarget.targetId);
    await waitFor(
      () => cdp.evaluate('typeof chrome?.action?.onClicked !== "undefined"', swSessionId),
      'service worker ready',
    );

    const openAndLoad = async (url) => {
      const { targetId } = await cdp.send('Target.createTarget', { url });
      const sessionId = await waitFor(
        () => sessionsByTargetId.get(targetId),
        `attach to ${url}`,
      );
      await cdp.send('Page.enable', {}, sessionId);
      await cdp.send('Target.activateTarget', { targetId });
      await waitFor(
        () =>
          cdp.evaluate(
            `location.href === ${JSON.stringify(url)} && document.readyState === "complete"`,
            sessionId,
          ),
        `load ${url}`,
      );
      return { targetId, sessionId };
    };

    const findTabTargetId = async (url) =>
      waitFor(async () => {
        const { targetInfos } = await cdp.send('Target.getTargets', {
          filter: [{ type: 'tab' }],
        });
        return targetInfos.find((t) => t.url === url)?.targetId ?? null;
      }, `tab target for ${url}`);

    // 1. Open article tab & set 860x800 viewport before triggering extraction/playback
    const articleUrl = `${baseUrl}/article.html`;
    const articleTab = await openAndLoad(articleUrl);
    await cdp.send(
      'Emulation.setDeviceMetricsOverride',
      {
        width: 860,
        height: 800,
        deviceScaleFactor: 1,
        mobile: false,
      },
      articleTab.sessionId,
    );
    await new Promise((r) => setTimeout(r, 150));

    await cdp.send('Extensions.triggerAction', {
      id: extId,
      targetId: await findTabTargetId(articleUrl),
    });

    // Wait for extracted state before opening the Side Panel capture tab
    await waitFor(
      () =>
        cdp.evaluate(
          `chrome.storage.session.get('chrome_reader_session_state_v1').then(r => Boolean(r.chrome_reader_session_state_v1?.document?.chunks?.length))`,
          swSessionId,
        ),
      'article extraction stored in session',
    );

    // 2. Open Side Panel page tab cleanly at 420x800 for sharp capture
    const sidePanelUrl = `chrome-extension://${extId}/sidepanel/sidepanel.html`;
    const spPage = await openAndLoad(sidePanelUrl);
    await waitFor(
      () =>
        cdp.evaluate(
          `document.getElementById('badge-source')?.textContent === 'Article' && document.querySelectorAll('.cr-chunk').length >= 6 && document.getElementById('error-card')?.hidden === true`,
          spPage.sessionId,
        ),
      'Side Panel loaded with extracted article and zero error cards',
    );

    // Select 1.1x speed preset and play chunk 1 (heading -> first paragraph)
    await cdp.evaluate(`document.querySelector('[data-speed="1.1"]')?.click()`, spPage.sessionId);
    await cdp.evaluate(`document.getElementById('btn-play-pause')?.click()`, spPage.sessionId);
    await waitFor(
      () =>
        cdp.evaluate(
          `document.getElementById('speed-label')?.textContent?.trim() === '1.10x' && document.getElementById('btn-play-pause')?.textContent?.includes('Pause')`,
          spPage.sessionId,
        ),
      'playback active at 1.10x',
    );
    // Jump to chunk 2 so progress bar and mid-article sentence highlight show cleanly
    await cdp.evaluate(`document.querySelector('.cr-chunk[data-chunk-index="2"]')?.click()`, spPage.sessionId);
    await waitFor(
      () =>
        cdp.evaluate(
          `Number(document.querySelector('.cr-chunk.is-active')?.getAttribute('data-chunk-index')) >= 2 && document.getElementById('playback-error-banner')?.hidden === true && document.getElementById('error-card')?.hidden === true`,
          spPage.sessionId,
        ),
      'active chunk >= 2 with zero errors',
    );

    // Verify synchronized in-page CSS Custom Highlights match the active Side Panel chunk
    const spActiveChunkText = await cdp.evaluate(
      `document.querySelector('.cr-chunk.is-active')?.textContent?.replace(/\\s+/g, ' ').trim() ?? ''`,
      spPage.sessionId,
    );
    assert.ok(
      spActiveChunkText.includes('Good audio narration does more than read words sequentially.'),
      `Unexpected active chunk text in Side Panel: ${spActiveChunkText}`,
    );

    await waitFor(
      () =>
        cdp.evaluate(
          `(() => {
            const chunkHl = CSS.highlights.get('chrome-reader-chunk');
            const blockHl = CSS.highlights.get('chrome-reader-block');
            if (!chunkHl || chunkHl.size !== 1 || !blockHl || blockHl.size !== 1) return false;
            const range = Array.from(chunkHl)[0];
            const txt = range ? range.toString().replace(/\\s+/g, ' ').trim() : '';
            return txt.includes('Good audio narration does more than read words sequentially.');
          })()`,
          articleTab.sessionId,
        ),
      'in-page CSS.highlights synchronized with chunk 2',
    );

    const highlightCheck = await cdp.evaluate(
      `(() => {
        const range = Array.from(CSS.highlights.get('chrome-reader-chunk'))[0];
        return {
          text: range ? range.toString().replace(/\\s+/g, ' ').trim() : '',
          markCount: document.querySelectorAll('mark').length,
        };
      })()`,
      articleTab.sessionId,
    );
    assert.equal(highlightCheck.text, spActiveChunkText, 'In-page highlight text must match active Side Panel chunk');
    assert.equal(highlightCheck.markCount, 0, 'In-page highlight must not inject <mark> elements');

    const spLightPng = path.join(tempWorkDir, 'sidepanel-light.png');
    await capturePng(cdp, spPage.sessionId, 420, 800, spLightPng);

    // 3. Switch to Dark mode + open Outline drawer for Screenshot 2
    await cdp.evaluate(`document.getElementById('btn-toggle-theme')?.click()`, spPage.sessionId);
    await waitFor(
      () =>
        cdp.evaluate(
          `document.documentElement.dataset.theme === 'dark'`,
          spPage.sessionId,
        ),
      'dark theme active',
    );
    await cdp.evaluate(`document.getElementById('btn-toggle-outline')?.click()`, spPage.sessionId);
    await waitFor(
      () =>
        cdp.evaluate(
          `document.getElementById('outline-drawer')?.hidden === false && document.querySelectorAll('#outline-list button').length >= 2`,
          spPage.sessionId,
        ),
      'outline drawer open in dark mode',
    );

    const spDarkPng = path.join(tempWorkDir, 'sidepanel-dark.png');
    await capturePng(cdp, spPage.sessionId, 420, 800, spDarkPng);

    // Activate articleTab so Chrome paints ::highlight(...) on the foreground page before capture
    await cdp.send('Target.activateTarget', { targetId: articleTab.targetId });
    await new Promise((r) => setTimeout(r, 250));
    const postActivateHighlightText = await cdp.evaluate(
      `(() => {
        const chunkHl = CSS.highlights.get('chrome-reader-chunk');
        if (!chunkHl || chunkHl.size !== 1) return '';
        const range = Array.from(chunkHl)[0];
        return range ? range.toString().replace(/\\s+/g, ' ').trim() : '';
      })()`,
      articleTab.sessionId,
    );
    assert.equal(
      postActivateHighlightText,
      spActiveChunkText,
      'In-page CSS highlight must still match chunk 2 after activating article tab',
    );

    const articleLeftPng = path.join(tempWorkDir, 'article-left.png');
    await capturePng(cdp, articleTab.sessionId, 860, 800, articleLeftPng);

    // 4. Capture 440x280 Promo Small Tile
    const promoPage = await openAndLoad(`${baseUrl}/promo.html`);
    const promoRawPng = path.join(tempWorkDir, 'promo-raw.png');
    await capturePng(cdp, promoPage.sessionId, 440, 280, promoRawPng);

    // 5. Composite & convert to 24-bit RGB PNGs (no alpha) using Python Pillow
    const screenshot1Path = path.join(RELEASE_DIR, 'screenshot-1-light-1280x800.png');
    const screenshot2Path = path.join(RELEASE_DIR, 'screenshot-2-dark-1280x800.png');
    const promoOutPath = path.join(RELEASE_DIR, 'promo-small-440x280.png');

    const compositeScript = `
import sys
from PIL import Image, ImageDraw

left_path, sp_light_path, sp_dark_path, promo_raw_path, out1, out2, out_promo = sys.argv[1:]

left = Image.open(left_path).convert('RGB')
sp_light = Image.open(sp_light_path).convert('RGB')
sp_dark = Image.open(sp_dark_path).convert('RGB')
promo = Image.open(promo_raw_path).convert('RGB')

assert left.size == (860, 800), f'Unexpected left size: {left.size}'
assert sp_light.size == (420, 800), f'Unexpected sp_light size: {sp_light.size}'
assert sp_dark.size == (420, 800), f'Unexpected sp_dark size: {sp_dark.size}'
assert promo.size == (440, 280), f'Unexpected promo size: {promo.size}'

def build_composite(right_img, border_color, out_path):
    canvas = Image.new('RGB', (1280, 800), (255, 255, 255))
    canvas.paste(left, (0, 0))
    canvas.paste(right_img, (860, 0))
    draw = ImageDraw.Draw(canvas)
    draw.line([(859, 0), (859, 799)], fill=border_color, width=1)
    assert canvas.mode == 'RGB' and canvas.size == (1280, 800)
    canvas.save(out_path, format='PNG', optimize=True)

build_composite(sp_light, (218, 220, 224), out1)
build_composite(sp_dark, (60, 64, 67), out2)

assert promo.mode == 'RGB' and promo.size == (440, 280)
promo.save(out_promo, format='PNG', optimize=True)
print('Saved CWS PNG assets cleanly.')
`;

    execFileSync(
      'python3',
      [
        '-c',
        compositeScript,
        articleLeftPng,
        spLightPng,
        spDarkPng,
        promoRawPng,
        screenshot1Path,
        screenshot2Path,
        promoOutPath,
      ],
      { stdio: 'inherit' },
    );

    console.log(`Generated:\n- ${screenshot1Path}\n- ${screenshot2Path}\n- ${promoOutPath}`);
  } finally {
    if (cdp) cdp.close();
    if (chromeProc && chromeProc.exitCode === null) {
      chromeProc.kill('SIGTERM');
    }
    await new Promise((r) => setTimeout(r, 200));
    if (chromeProc && chromeProc.exitCode === null) {
      chromeProc.kill('SIGKILL');
    }
    server.close();
    fs.rmSync(tempWorkDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('capture-cws-assets failed:', err);
  process.exitCode = 1;
});
