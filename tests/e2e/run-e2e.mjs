import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';

const CHROME_PATH = process.env.CHROME_BIN || '/usr/bin/google-chrome';
const DIST_DIR = path.resolve('dist');
const SETTINGS_STORAGE_KEY = 'chrome_reader_settings_v1';
const SESSION_STATE_KEY = 'chrome_reader_session_state_v1';

const MOCK_WEB_SPEECH_SCRIPT = `(() => {
  if (!location.href.endsWith('/offscreen/offscreen.html')) return;
  if (globalThis.__crMockWebSpeechInstalled) return;
  globalThis.__crMockWebSpeechInstalled = true;
  globalThis.__mockSpokenTexts = [];
  let activeTimer = null;
  let activeUtt = null;
  const voices = [
    { voiceURI: 'Mock US English', name: 'Mock US English', lang: 'en-US', localService: true, default: true },
    { voiceURI: 'Mock Spanish', name: 'Mock Spanish', lang: 'es-ES', localService: true, default: false },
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
      }, 900);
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

async function createSamplePdfBytes() {
  const pdfDoc = await PDFDocument.create();
  const regular = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const bold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

  const page = pdfDoc.addPage([612, 792]);
  page.drawText('Synthetic PDF Acceptance Title', {
    x: 54,
    y: 700,
    size: 20,
    font: bold,
    color: rgb(0, 0, 0),
  });
  page.drawText('Dr. Ada Lovelace verified PDF streaming in the U.S. cleanly [1].', {
    x: 54,
    y: 660,
    size: 11,
    font: regular,
    color: rgb(0, 0, 0),
  });
  page.drawText('Skip raw links like https://pdf-noise.example.org/raw cleanly.', {
    x: 54,
    y: 642,
    size: 11,
    font: regular,
    color: rgb(0, 0, 0),
  });
  page.drawText('PDF Section Two', {
    x: 54,
    y: 600,
    size: 15,
    font: bold,
    color: rgb(0, 0, 0),
  });
  page.drawText('Second PDF section validates offscreen parsing and outline extraction.', {
    x: 54,
    y: 572,
    size: 11,
    font: regular,
    color: rgb(0, 0, 0),
  });
  return Buffer.from(await pdfDoc.save());
}

const ARTICLE_HTML = `<!doctype html>
<html lang="en-US">
  <head>
    <meta charset="utf-8" />
    <title>E2E Structure-Aware Reading Article</title>
  </head>
  <body>
    <nav>NAV_NOISE_DO_NOT_SPEAK</nav>
    <main>
      <article>
        <h1>Structure Aware Read Aloud E2E</h1>
        <p>
          Dr. Elena Vance tested Chrome Reader in the U.S. at 3.14 p.m. cleanly [1].
          Visit https://noise.example.org/ignored for raw reference logs [12, 14].
          This first paragraph ends with a third sentence for fine navigation!
        </p>
        <h2>Section Two: Hybrid Buffering</h2>
        <p>
          Lookahead synthesis fetches upcoming chunks ahead of current playback.
          Speed control scales remaining time dynamically across rates.
        </p>
        <blockquote>
          Quoted passages pause distinctly before and after reading.
        </blockquote>
        <ul>
          <li>First list item checks semantic pacing.</li>
          <li>Second list item finishes the list cleanly.</li>
        </ul>
        <pre><code>console.log("SKIP_E2E_CODE_BLOCK");</code></pre>
        <figure>
          <figcaption>Figure 1: End-to-end audio telemetry trace.</figcaption>
        </figure>
      </article>
    </main>
    <footer>FOOTER_NOISE_DO_NOT_SPEAK</footer>
  </body>
</html>`;

const SELECTION_FRAME_HTML = `<!doctype html>
<html lang="en-US">
  <head>
    <meta charset="utf-8" />
    <title>Selection Frame</title>
  </head>
  <body>
    <p id="iframe-p">Iframe selection paragraph spoken cleanly by Chrome Reader.</p>
  </body>
</html>`;

const SELECTION_LAB_HTML = `<!doctype html>
<html lang="en-US">
  <head>
    <meta charset="utf-8" />
    <title>Selection Lab E2E</title>
  </head>
  <body>
    <main>
      <h1>Selection Lab</h1>
      <p id="normal-p">Normal HTML selection sentence one. Unselected trailing text.</p>
      <iframe id="sel-iframe" src="/selection-frame.html"></iframe>
      <textarea id="sel-textarea">Prefix ignored. Selected textarea text for read aloud. Suffix ignored.</textarea>
      <div id="shadow-host"></div>
    </main>
    <script>
      const host = document.getElementById('shadow-host');
      const root = host.attachShadow({ mode: 'open' });
      const p = document.createElement('p');
      p.id = 'shadow-p';
      p.textContent = 'Open shadow DOM text selected for read aloud.';
      root.appendChild(p);
    </script>
  </body>
</html>`;

const DEVSITE_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Looker Studio quickstart | Looker Studio | Google Cloud Documentation</title>
  </head>
  <body>
    <article class="devsite-article">
      <h1 class="devsite-page-title">
        Looker Studio quickstart
        <span data-nosnippet="">
          <devsite-actions>
            <devsite-feature-tooltip>
              <span slot="popout-heading">Stay organized with collections</span>
              <span>Save and categorize content based on your preferences.</span>
            </devsite-feature-tooltip>
            <devsite-bookmark></devsite-bookmark>
            <devsite-llm-tools></devsite-llm-tools>
          </devsite-actions>
        </span>
      </h1>
      <div class="devsite-article-body">
        <p>In this tutorial, you learn how to build a structured report cleanly.</p>
        <ul>
          <li>Create a new report from a template.</li>
          <li>Connect a data source to your report.</li>
        </ul>
      </div>
      <div class="devsite-content-footer">
        <p>Except as otherwise noted, the content of this page is licensed under Creative Commons.</p>
        <p>Last updated 2026-04-14 UTC.</p>
      </div>
    </article>
  </body>
</html>`;

const CROSS_FRAME_HTML = `<!doctype html>
<html lang="en-US">
  <head>
    <meta charset="utf-8" />
    <title>Cross-Origin Embedded Frame</title>
  </head>
  <body>
    <p id="cross-frame-p">Cross-origin frame selected text.</p>
  </body>
</html>`;

const SKILLS_EMBED_FRAME_HTML = `<!doctype html>
<html lang="en-US">
  <head>
    <meta charset="utf-8" />
    <title>Skills Embedded Lesson Frame</title>
  </head>
  <body>
    <main>
      <h1 id="embed-h1">Introduction to AI Agents</h1>
      <p id="embed-p1">An AI agent is a system that reasons and uses tools to achieve goals.</p>
      <h2 id="embed-h2">AI Agents vs. traditional chatbots</h2>
      <p id="embed-p2">Traditional chatbots follow predefined rules rather than planning autonomously.</p>
    </main>
  </body>
</html>`;

function buildSkillsDocHtml(crossOriginBaseUrl) {
  return `<!doctype html>
<html lang="en-US">
  <head>
    <meta charset="utf-8" />
    <title>Authentication and authorization for AI Agents</title>
  </head>
  <body>
    <main>
      <article>
        <h1 id="skills-main-h1">Authentication and authorization for AI Agents</h1>
        <h2 id="skills-main-h2">Scoped Credentials</h2>
        <p id="skills-main-p">Before deploying an AI Agent, configure scoped credentials and least-privilege access policies.</p>
        <hallofmirrors-doc id="skills-wc"></hallofmirrors-doc>
        <iframe id="skills-same-frame" src="/skills-embed-frame.html"></iframe>
        <iframe id="skills-cross-frame" src="${crossOriginBaseUrl}/cross-frame.html"></iframe>
      </article>
    </main>
    <script>
      class HallOfMirrorsDoc extends HTMLElement {
        connectedCallback() {
          if (this.shadowRoot) return;
          const root = this.attachShadow({ mode: 'open' });
          const h2 = document.createElement('h2');
          h2.id = 'skills-shadow-h2';
          h2.textContent = 'Defining AI Agents';
          const p = document.createElement('p');
          p.id = 'skills-shadow-p';
          p.textContent = 'Imagine your AI Agent is a new employee. What permissions and tools do they need to work safely?';
          root.appendChild(h2);
          root.appendChild(p);
        }
      }
      customElements.define('hallofmirrors-doc', HallOfMirrorsDoc);
    </script>
  </body>
</html>`;
}

function buildSkillsQlIframeHtml(crossOriginBaseUrl) {
  return `<!doctype html>
<html lang="en-US">
  <head>
    <meta charset="utf-8" />
    <title>Skills QL Shadow Iframe Lesson</title>
  </head>
  <body>
    <main>
      <article>
        <h1 id="ql-main-h1">QL Embedded Lesson</h1>
        <p id="ql-main-p">Light DOM lesson summary outside the embedded frame.</p>
        <ql-iframe id="ql-lesson-frame"></ql-iframe>
      </article>
    </main>
    <script>
      class QlIframeElement extends HTMLElement {
        connectedCallback() {
          if (this.shadowRoot) return;
          const root = this.attachShadow({ mode: 'open' });
          const wrap = document.createElement('div');
          wrap.className = 'ql-frame-wrap';
          const iframe = document.createElement('iframe');
          iframe.id = 'ql-shadow-iframe';
          iframe.src = ${JSON.stringify(`${crossOriginBaseUrl}/cross-frame.html`)};
          wrap.appendChild(iframe);
          root.appendChild(wrap);
        }
      }
      customElements.define('ql-iframe', QlIframeElement);
    </script>
  </body>
</html>`;
}

async function startFixtureServer() {
  const pdfBytes = await createSamplePdfBytes();

  const crossServer = http.createServer((req, res) => {
    const reqPath = (req.url || '/').split('?')[0];
    if (reqPath === '/cross-frame.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(CROSS_FRAME_HTML);
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('Not found');
  });
  await new Promise((resolve) => crossServer.listen(0, resolve));
  const crossAddr = crossServer.address();
  assert.ok(crossAddr && typeof crossAddr === 'object');
  const crossOriginBaseUrl = `http://localhost:${crossAddr.port}`;
  const skillsDocHtml = buildSkillsDocHtml(crossOriginBaseUrl);
  const skillsQlIframeHtml = buildSkillsQlIframeHtml(crossOriginBaseUrl);

  const server = http.createServer((req, res) => {
    const reqPath = (req.url || '/').split('?')[0];
    if (reqPath === '/article.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(ARTICLE_HTML);
      return;
    }
    if (reqPath === '/selection-lab.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(SELECTION_LAB_HTML);
      return;
    }
    if (reqPath === '/selection-frame.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(SELECTION_FRAME_HTML);
      return;
    }
    if (reqPath === '/devsite.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(DEVSITE_HTML);
      return;
    }
    if (reqPath === '/skills-doc.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(skillsDocHtml);
      return;
    }
    if (reqPath === '/skills-ql-iframe.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(skillsQlIframeHtml);
      return;
    }
    if (reqPath === '/skills-embed-frame.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(SKILLS_EMBED_FRAME_HTML);
      return;
    }
    if (reqPath === '/sample.pdf') {
      res.writeHead(200, {
        'content-type': 'application/pdf',
        'content-length': String(pdfBytes.byteLength),
      });
      res.end(pdfBytes);
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('Not found');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  return {
    server,
    crossServer,
    baseUrl: `http://127.0.0.1:${addr.port}`,
    crossOriginBaseUrl,
  };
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

    this.ws.addEventListener('close', (ev) => {
      for (const [id, entry] of this.pending.entries()) {
        this.pending.delete(id);
        entry.reject(
          new Error(`CDP WebSocket closed while waiting for ${entry.method} (code=${ev.code})`),
        );
      }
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
            try {
              fn(msg.params ?? {}, msg.sessionId ?? null);
            } catch (err) {
              console.error(`CDP listener error on ${msg.method}:`, err);
            }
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
    if (sessionId) {
      payload.sessionId = sessionId;
    }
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
    } catch {
      // Ignore close error
    }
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
      reject(new Error(`Timed out waiting for Chrome DevTools WS URL. stderr:\n${stderrBuf}`));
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
      reject(new Error(`Chrome exited prematurely (${code}). stderr:\n${stderrBuf}`));
    });
  });

  return { proc, wsUrl };
}

async function runE2E() {
  assert.ok(fs.existsSync(DIST_DIR), 'dist/ missing — run npm run build first');
  assert.ok(fs.existsSync(CHROME_PATH), `Chrome binary missing at ${CHROME_PATH}`);

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chrome-reader-e2e-'));
  const { server, crossServer, baseUrl, crossOriginBaseUrl } = await startFixtureServer();
  let chromeProc = null;
  let cdp = null;

  try {
    const launched = await launchChrome(userDataDir);
    chromeProc = launched.proc;

    cdp = new CdpClient(launched.wsUrl);
    await cdp.connect();

    const targets = new Map(); // targetId -> { targetId, type, url, sessionId }
    const sessionsByTargetId = new Map();
    const extensionExceptions = [];

    cdp.on('Target.targetCreated', ({ targetInfo }) => {
      targets.set(targetInfo.targetId, { ...targetInfo });
    });
    cdp.on('Target.targetInfoChanged', ({ targetInfo }) => {
      const prev = targets.get(targetInfo.targetId) ?? {};
      targets.set(targetInfo.targetId, { ...prev, ...targetInfo });
    });
    cdp.on('Target.targetDestroyed', ({ targetId }) => {
      targets.delete(targetId);
      sessionsByTargetId.delete(targetId);
    });
    cdp.on('Target.attachedToTarget', ({ sessionId, targetInfo }) => {
      sessionsByTargetId.set(targetInfo.targetId, sessionId);
      targets.set(targetInfo.targetId, { ...targetInfo, sessionId });
      void (async () => {
        try {
          await cdp.send('Runtime.enable', {}, sessionId).catch(() => {});
          if (targetInfo?.type !== 'browser_ui' && targetInfo?.type !== 'service_worker') {
            await Promise.all([
              cdp.send('Page.enable', {}, sessionId).catch(() => {}),
              cdp
                .send(
                  'Page.addScriptToEvaluateOnNewDocument',
                  { source: MOCK_WEB_SPEECH_SCRIPT },
                  sessionId,
                )
                .catch(() => {}),
            ]);
          }
          if (targetInfo?.url?.endsWith('/offscreen/offscreen.html')) {
            await cdp
              .send(
                'Runtime.evaluate',
                { expression: MOCK_WEB_SPEECH_SCRIPT },
                sessionId,
              )
              .catch(() => {});
          }
        } finally {
          await cdp.send('Runtime.runIfWaitingForDebugger', {}, sessionId).catch(() => {});
        }
      })();
    });

    cdp.on('Runtime.exceptionThrown', ({ exceptionDetails }, sessionId) => {
      const matchedTarget = [...targets.values()].find((t) => t.sessionId === sessionId);
      if (matchedTarget?.url?.startsWith('chrome-extension://')) {
        extensionExceptions.push(
          `${matchedTarget.url}: ${exceptionDetails?.text ?? ''} ${exceptionDetails?.exception?.description ?? ''}`,
        );
      }
    });

    await cdp.send('Target.setDiscoverTargets', { discover: true });
    await cdp.send('Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: true,
      flatten: true,
    });

    // 1. Load unpacked MV3 extension from dist/
    const { id: extId } = await cdp.send('Extensions.loadUnpacked', {
      path: DIST_DIR,
    });
    assert.ok(extId && extId.length > 0, 'Expected non-empty extension ID');
    console.log(`[E2E] Loaded unpacked extension: ${extId}`);

    const swTarget = await waitFor(
      () =>
        [...targets.values()].find(
          (t) =>
            t.type === 'service_worker' &&
            t.url === `chrome-extension://${extId}/background/service-worker.js` &&
            sessionsByTargetId.has(t.targetId),
        ),
      'extension service_worker target',
    );
    const swSessionId = sessionsByTargetId.get(swTarget.targetId);
    assert.ok(swSessionId);
    // Ensure service worker ESM module top-level listeners are fully registered
    await waitFor(
      () => cdp.evaluate('typeof chrome?.action?.onClicked !== "undefined"', swSessionId),
      'service worker listeners registered',
    );

    const readSessionState = () =>
      cdp.evaluate(
        `chrome.storage.session.get(${JSON.stringify(SESSION_STATE_KEY)}).then(r => r[${JSON.stringify(SESSION_STATE_KEY)}] ?? null)`,
        swSessionId,
      );

    // Helper to open a page tab and wait until target URL actually finishes loading
    const openAndLoadPage = async (url) => {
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
        `readyState complete on ${url}`,
      );
      return { targetId, sessionId };
    };

    // Helper to resolve Chrome's 'tab' targetId required by Extensions.triggerAction
    const findTabTargetId = async (url) =>
      waitFor(async () => {
        const { targetInfos } = await cdp.send('Target.getTargets', {
          filter: [{ type: 'tab' }],
        });
        const exact = targetInfos.find((t) => t.url === url);
        return exact?.targetId ?? null;
      }, `tab target for ${url}`);

    // 2. Open /article.html and trigger toolbar action via Extensions.triggerAction
    const articleUrl = `${baseUrl}/article.html`;
    const articleTab = await openAndLoadPage(articleUrl);
    await new Promise((r) => setTimeout(r, 150));
    await cdp.send('Extensions.triggerAction', {
      id: extId,
      targetId: await findTabTargetId(articleUrl),
    });

    let lastArticleDiag = null;
    const articleState = await waitFor(async () => {
      const s = await readSessionState();
      lastArticleDiag = s;
      if (s?.extractionError) {
        throw new Error(
          `Article extraction returned error ${s.extractionError.code}: ${s.extractionError.message}`,
        );
      }
      return s?.document?.url?.endsWith('/article.html') ? s : null;
    }, 'article extraction in chrome.storage.session').catch((err) => {
      throw new Error(`${err.message} (lastSession=${JSON.stringify(lastArticleDiag)})`);
    });

    assert.equal(articleState.document.sourceType, 'article');
    assert.ok(articleState.document.chunks.length >= 6);
    const articleSpoken = articleState.document.chunks.map((c) => c.text).join(' ');
    assert.match(articleSpoken, /Dr\. Elena Vance tested Chrome Reader in the U\.S\. at 3\.14 p\.m\. cleanly\./);
    assert.ok(!articleSpoken.includes('https://noise.example.org'));
    assert.ok(!articleSpoken.includes('[1]'));
    assert.ok(!articleSpoken.includes('[12, 14]'));
    assert.ok(!articleSpoken.includes('SKIP_E2E_CODE_BLOCK'));
    assert.ok(!articleSpoken.includes('NAV_NOISE_DO_NOT_SPEAK'));
    assert.ok(!articleSpoken.includes('FOOTER_NOISE_DO_NOT_SPEAK'));
    console.log(`[E2E] Article extracted cleanly (${articleState.document.chunks.length} chunks).`);

    // 3. Open /sample.pdf and trigger toolbar action -> verify offscreen pdfjs-dist extraction
    const pdfUrl = `${baseUrl}/sample.pdf`;
    const pdfTab = await openAndLoadPage(pdfUrl);
    // Give Chrome's built-in PDF viewer embed a moment to initialize
    await new Promise((r) => setTimeout(r, 400));
    await cdp.send('Extensions.triggerAction', {
      id: extId,
      targetId: await findTabTargetId(pdfUrl),
    });

    const pdfState = await waitFor(async () => {
      const s = await readSessionState();
      return s?.document?.url?.endsWith('/sample.pdf') ? s : null;
    }, 'PDF extraction via offscreen pdfjs-dist', 20_000);

    assert.equal(pdfState.document.sourceType, 'pdf');
    const pdfSpoken = pdfState.document.chunks.map((c) => c.text).join(' ');
    assert.match(pdfSpoken, /Synthetic PDF Acceptance Title/);
    assert.match(pdfSpoken, /PDF Section Two/);
    assert.ok(!pdfSpoken.includes('https://pdf-noise.example.org/raw'));
    assert.ok(!pdfSpoken.includes('[1]'));
    console.log(`[E2E] PDF extracted cleanly in offscreen (${pdfState.document.chunks.length} chunks).`);

    // Re-trigger action on /article.html so the rich multi-section article is active
    await cdp.send('Target.activateTarget', { targetId: articleTab.targetId });
    await cdp.send('Extensions.triggerAction', {
      id: extId,
      targetId: await findTabTargetId(articleUrl),
    });
    const firstReloadedArticle = await waitFor(async () => {
      const s = await readSessionState();
      return s?.document?.url?.endsWith('/article.html') ? s : null;
    }, 'load article.html before Side Panel Read Page PDF test');

    // 3b. Switch active tab back to /sample.pdf and click #btn-read-page (mode: 'article') in real Side Panel
    const sidePanelUrl = `chrome-extension://${extId}/sidepanel/sidepanel.html`;
    const realSidePanelTarget = await waitFor(
      () =>
        [...targets.values()].find(
          (t) =>
            t.url === sidePanelUrl &&
            t.type === 'page' &&
            sessionsByTargetId.has(t.targetId),
        ),
      'real Side Panel target',
    );
    const realSpSessionId = sessionsByTargetId.get(realSidePanelTarget.targetId);
    const distManifest = JSON.parse(
      fs.readFileSync(path.join(DIST_DIR, 'manifest.json'), 'utf8'),
    );
    assert.equal(distManifest.version, '1.1.3');
    const expectedVersionLabel = `v${distManifest.version}`;
    await waitFor(
      () =>
        cdp.evaluate(
          `(() => {
            const el = document.getElementById('app-version');
            if (!el) return false;
            const rect = el.getBoundingClientRect();
            return el.textContent?.trim() === ${JSON.stringify(expectedVersionLabel)} && rect.width > 0 && rect.height > 0 && getComputedStyle(el).display !== 'none';
          })()`,
          realSpSessionId,
        ),
      `real Side Panel #app-version visible (${expectedVersionLabel})`,
    );
    console.log(`[E2E] Side Panel #app-version visible and matched manifest (${expectedVersionLabel}).`);

    await waitFor(
      () =>
        cdp.evaluate(
          `document.getElementById('badge-source')?.textContent === 'Article'`,
          realSpSessionId,
        ),
      'real Side Panel displaying Article badge before #btn-read-page PDF click',
    );

    await cdp.send('Target.activateTarget', { targetId: pdfTab.targetId });
    await cdp.evaluate(`document.getElementById('btn-read-page').click()`, realSpSessionId);

    const btnReadPdfState = await waitFor(async () => {
      const s = await readSessionState();
      if (s?.extractionError) {
        throw new Error(
          `#btn-read-page on PDF failed with ${s.extractionError.code}: ${s.extractionError.message}`,
        );
      }
      return s?.document?.url?.endsWith('/sample.pdf') &&
        s?.document?.docId !== pdfState.document.docId &&
        s?.document?.docId !== firstReloadedArticle.document.docId
        ? s
        : null;
    }, 'Side Panel #btn-read-page (mode: article) PDF extraction');
    assert.equal(btnReadPdfState.document.sourceType, 'pdf');
    assert.match(
      btnReadPdfState.document.chunks.map((c) => c.text).join(' '),
      /Synthetic PDF Acceptance Title/,
    );
    await waitFor(
      () =>
        cdp.evaluate(
          `!CSS.highlights.has('chrome-reader-chunk') && !CSS.highlights.has('chrome-reader-block')`,
          articleTab.sessionId,
        ),
      'articleTab CSS.highlights cleared when loading PDF document',
    );
    await waitFor(
      () =>
        cdp.evaluate(
          `document.getElementById('badge-source')?.textContent === 'PDF' && (document.getElementById('reader-blocks')?.textContent ?? '').includes('Synthetic PDF Acceptance Title')`,
          realSpSessionId,
        ),
      'real Side Panel updated UI to PDF after #btn-read-page',
    );
    console.log(
      `[E2E] Side Panel #btn-read-page (mode: 'article') on PDF succeeded (${btnReadPdfState.document.chunks.length} chunks).`,
    );

    // 3c. Exercise #btn-read-selection in the real Side Panel across:
    // (a) normal HTML, (b) <iframe>, (c) <textarea>, (d) open Shadow DOM, and (e) /sample.pdf
    const selectionLabUrl = `${baseUrl}/selection-lab.html`;
    const selectionTab = await openAndLoadPage(selectionLabUrl);
    await waitFor(
      () =>
        cdp.evaluate(
          `Boolean(document.getElementById('sel-iframe')?.contentDocument?.getElementById('iframe-p')) && Boolean(document.getElementById('shadow-host')?.shadowRoot?.getElementById('shadow-p'))`,
          selectionTab.sessionId,
        ),
      'selection-lab iframe and shadow root ready',
    );
    await cdp.send('Extensions.triggerAction', {
      id: extId,
      targetId: await findTabTargetId(selectionLabUrl),
    });
    const selectionLabInitState = await waitFor(async () => {
      const s = await readSessionState();
      return s?.document?.url?.endsWith('/selection-lab.html') ? s : null;
    }, 'grant activeTab on selection-lab.html');

    const waitForSelectionDoc = async (prevDocId, expectedSubstring, label) => {
      const nextState = await waitFor(async () => {
        const s = await readSessionState();
        if (s?.extractionError) {
          throw new Error(
            `${label} returned error ${s.extractionError.code}: ${s.extractionError.message}`,
          );
        }
        return s?.document?.docId &&
          s.document.docId !== prevDocId &&
          s.document.sourceType === 'selection'
          ? s
          : null;
      }, label);
      const spoken = nextState.document.chunks.map((c) => c.text).join(' ');
      assert.ok(
        spoken.includes(expectedSubstring),
        `Expected ${label} spoken text to include "${expectedSubstring}", got "${spoken}"`,
      );
      await waitFor(
        () =>
          cdp.evaluate(
            `document.getElementById('badge-source')?.textContent === 'Selection' && (document.getElementById('reader-blocks')?.textContent ?? '').includes(${JSON.stringify(expectedSubstring)})`,
            realSpSessionId,
          ),
        `real Side Panel UI updated for ${label}`,
      );
      return nextState;
    };

    // (a) Normal HTML selection
    await cdp.evaluate(
      `(() => {
        const p = document.getElementById('normal-p');
        const range = document.createRange();
        range.setStart(p.firstChild, 0);
        range.setEnd(p.firstChild, 'Normal HTML selection sentence one.'.length);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
      })()`,
      selectionTab.sessionId,
    );
    await cdp.evaluate(`document.getElementById('btn-read-selection').click()`, realSpSessionId);
    const normalSelState = await waitForSelectionDoc(
      selectionLabInitState.document.docId,
      'Normal HTML selection sentence one.',
      'normal HTML selection',
    );
    assert.ok(
      !normalSelState.document.chunks.map((c) => c.text).join(' ').includes('Unselected trailing text'),
    );
    await waitFor(
      () =>
        cdp.evaluate(
          `CSS.highlights.get('chrome-reader-chunk')?.size === 1`,
          selectionTab.sessionId,
        ),
      'in-page CSS.highlights applied for normal HTML selection',
    );

    // (b) <iframe> selection
    await cdp.evaluate(
      `(() => {
        window.getSelection().removeAllRanges();
        const iframe = document.getElementById('sel-iframe');
        const iframeDoc = iframe.contentDocument;
        const p = iframeDoc.getElementById('iframe-p');
        const sel = iframeDoc.getSelection();
        sel.removeAllRanges();
        sel.selectAllChildren(p);
      })()`,
      selectionTab.sessionId,
    );
    await cdp.evaluate(`document.getElementById('btn-read-selection').click()`, realSpSessionId);
    await waitForSelectionDoc(
      normalSelState.document.docId,
      'Iframe selection paragraph spoken cleanly by Chrome Reader.',
      'iframe selection',
    );
    await waitFor(
      () =>
        cdp.evaluate(
          `document.getElementById('sel-iframe')?.contentWindow?.CSS?.highlights?.get('chrome-reader-chunk')?.size === 1`,
          selectionTab.sessionId,
        ),
      'subframe CSS.highlights applied for iframe selection',
    );
    const iframeSelDocId = (await readSessionState()).document.docId;

    // (c) <textarea> selection
    await cdp.evaluate(
      `(() => {
        const iframeDoc = document.getElementById('sel-iframe').contentDocument;
        iframeDoc.getSelection().removeAllRanges();
        window.getSelection().removeAllRanges();
        const ta = document.getElementById('sel-textarea');
        const target = 'Selected textarea text for read aloud.';
        const start = ta.value.indexOf(target);
        ta.focus();
        ta.setSelectionRange(start, start + target.length);
      })()`,
      selectionTab.sessionId,
    );
    await cdp.evaluate(`document.getElementById('btn-read-selection').click()`, realSpSessionId);
    const textareaSelState = await waitForSelectionDoc(
      iframeSelDocId,
      'Selected textarea text for read aloud.',
      'textarea selection',
    );
    const taSpoken = textareaSelState.document.chunks.map((c) => c.text).join(' ');
    assert.ok(!taSpoken.includes('Prefix ignored') && !taSpoken.includes('Suffix ignored'));

    // (d) Open Shadow DOM selection
    await cdp.evaluate(
      `(() => {
        const ta = document.getElementById('sel-textarea');
        ta.setSelectionRange(0, 0);
        ta.blur();
        const host = document.getElementById('shadow-host');
        const p = host.shadowRoot.getElementById('shadow-p');
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.setBaseAndExtent(p.firstChild, 0, p.firstChild, p.textContent.length);
      })()`,
      selectionTab.sessionId,
    );
    await cdp.evaluate(`document.getElementById('btn-read-selection').click()`, realSpSessionId);
    await waitForSelectionDoc(
      textareaSelState.document.docId,
      'Open shadow DOM text selected for read aloud.',
      'open Shadow DOM selection',
    );

    // (e) /sample.pdf selection shows clear PDF right-click guidance error card
    await cdp.send('Target.activateTarget', { targetId: pdfTab.targetId });
    await cdp.evaluate(`document.getElementById('btn-read-selection').click()`, realSpSessionId);
    await waitFor(
      () =>
        cdp.evaluate(
          `(() => {
            const card = document.getElementById('error-card');
            const title = document.getElementById('error-title')?.textContent ?? '';
            const body = document.getElementById('error-body')?.textContent ?? '';
            return Boolean(card && !card.hidden && title === 'No Readable Content Found' && body.includes('Read selected text aloud') && body.includes('built-in PDF viewer'));
          })()`,
          realSpSessionId,
        ),
      'real Side Panel PDF selection guidance error card',
    );
    const pdfSelErrState = await readSessionState();
    assert.equal(pdfSelErrState?.extractionError?.code, 'EMPTY_CONTENT');
    console.log('[E2E] Real Side Panel Selection checks (HTML, iframe, textarea, Shadow DOM, PDF guidance) passed.');

    await cdp.send('Target.closeTarget', { targetId: selectionTab.targetId });

    // 3d. DevSite custom element filtering + .devsite-article-body extraction + painted highlight check
    const devsiteUrl = `${baseUrl}/devsite.html`;
    const devsiteTab = await openAndLoadPage(devsiteUrl);
    await cdp.send('Extensions.triggerAction', {
      id: extId,
      targetId: await findTabTargetId(devsiteUrl),
    });
    const devsiteState = await waitFor(async () => {
      const s = await readSessionState();
      return s?.document?.url?.endsWith('/devsite.html') ? s : null;
    }, 'devsite.html extraction');
    const devsiteSpoken = devsiteState.document.chunks.map((c) => c.text).join(' ');
    assert.ok(devsiteSpoken.includes('Looker Studio quickstart'));
    assert.ok(devsiteSpoken.includes('In this tutorial, you learn how to build a structured report cleanly.'));
    assert.ok(devsiteSpoken.includes('Create a new report from a template.'));
    assert.ok(!devsiteSpoken.includes('Stay organized with collections'));
    assert.ok(!devsiteSpoken.includes('Save and categorize content'));
    await waitFor(
      () =>
        cdp.evaluate(
          `(() => {
            const hl = CSS.highlights.get('chrome-reader-chunk');
            const range = hl ? Array.from(hl)[0] : null;
            const txt = range ? range.toString().replace(/\\s+/g, ' ').trim() : '';
            return hl?.size === 1 && txt === 'Looker Studio quickstart';
          })()`,
          devsiteTab.sessionId,
        ),
      'devsite.html in-page CSS.highlights applied cleanly without tooltip noise',
    );
    await cdp.send('Target.closeTarget', { targetId: devsiteTab.targetId });
    console.log('[E2E] DevSite custom widget filtering and in-page highlight verified.');

    // 3e. skills.google-equivalent multi-heading embedded iframe + Web Component Shadow DOM + cross-origin iframe E2E
    const skillsUrl = `${baseUrl}/skills-doc.html`;
    const skillsTab = await openAndLoadPage(skillsUrl);
    await waitFor(
      () =>
        cdp.evaluate(
          `Boolean(document.getElementById('skills-wc')?.shadowRoot?.getElementById('skills-shadow-h2')) && Boolean(document.getElementById('skills-wc')?.shadowRoot?.getElementById('skills-shadow-p')) && Boolean(document.getElementById('skills-same-frame')?.contentDocument?.getElementById('embed-p2')) && Boolean(document.getElementById('skills-cross-frame'))`,
          skillsTab.sessionId,
        ),
      'skills-doc Web Component Shadow DOM, accessible embedded iframe, and cross-origin iframe ready',
    );
    await cdp.send('Extensions.triggerAction', {
      id: extId,
      targetId: await findTabTargetId(skillsUrl),
    });
    const skillsInitState = await waitFor(async () => {
      const s = await readSessionState();
      return s?.document?.url?.endsWith('/skills-doc.html') ? s : null;
    }, 'grant activeTab on skills-doc.html');

    // (0) Sidebar #btn-read-selection on main frame, accessible embedded iframe, and Shadow DOM
    // (0a) Main frame multi-heading selection via #btn-read-selection
    await cdp.evaluate(
      `(() => {
        const h1 = document.getElementById('skills-main-h1');
        const p = document.getElementById('skills-main-p');
        const sel = window.getSelection();
        const r = document.createRange();
        r.setStartBefore(h1);
        r.setEndAfter(p);
        sel.removeAllRanges();
        sel.addRange(r);
      })()`,
      skillsTab.sessionId,
    );
    await cdp.evaluate(`document.getElementById('btn-read-selection').click()`, realSpSessionId);
    const skillsMainBtnState = await waitForSelectionDoc(
      skillsInitState.document.docId,
      'Before deploying an AI Agent, configure scoped credentials',
      'skills-doc main-frame #btn-read-selection',
    );
    assert.equal(skillsMainBtnState.extractionNotice ?? null, null);
    assert.ok(skillsMainBtnState.document.blocks.some((b) => b.kind === 'h1'));
    assert.ok(skillsMainBtnState.document.blocks.some((b) => b.kind === 'h2'));

    // (0b) Accessible same-origin embedded iframe multi-heading selection via #btn-read-selection
    await cdp.evaluate(
      `(() => {
        window.getSelection().removeAllRanges();
        const iframeDoc = document.getElementById('skills-same-frame').contentDocument;
        const h1 = iframeDoc.getElementById('embed-h1');
        const p2 = iframeDoc.getElementById('embed-p2');
        const sel = iframeDoc.getSelection();
        const r = iframeDoc.createRange();
        r.setStartBefore(h1);
        r.setEndAfter(p2);
        sel.removeAllRanges();
        sel.addRange(r);
      })()`,
      skillsTab.sessionId,
    );
    await cdp.evaluate(`document.getElementById('btn-read-selection').click()`, realSpSessionId);
    const skillsIframeBtnState = await waitForSelectionDoc(
      skillsMainBtnState.document.docId,
      'Traditional chatbots follow predefined rules rather than planning autonomously.',
      'skills-doc accessible iframe #btn-read-selection',
    );
    assert.equal(skillsIframeBtnState.extractionNotice ?? null, null);
    assert.deepEqual(
      skillsIframeBtnState.document.blocks.map((b) => b.kind),
      ['h1', 'p', 'h2', 'p'],
    );
    const iframeH1Chunk = skillsIframeBtnState.document.chunks.find((c) => c.blockKind === 'h1');
    const iframeH2Chunk = skillsIframeBtnState.document.chunks.find((c) => c.blockKind === 'h2');
    const iframePChunk = skillsIframeBtnState.document.chunks.find((c) => c.blockKind === 'p');
    assert.ok(iframeH1Chunk && iframeH2Chunk && iframePChunk);
    assert.ok(
      iframeH1Chunk.prosody.pauseAfterMs > iframePChunk.prosody.pauseAfterMs,
      `Expected h1 pauseAfterMs (${iframeH1Chunk.prosody.pauseAfterMs}) > p (${iframePChunk.prosody.pauseAfterMs})`,
    );
    assert.ok(
      iframeH2Chunk.prosody.pauseAfterMs > iframePChunk.prosody.pauseAfterMs,
      `Expected h2 pauseAfterMs (${iframeH2Chunk.prosody.pauseAfterMs}) > p (${iframePChunk.prosody.pauseAfterMs})`,
    );
    await waitFor(
      () =>
        cdp.evaluate(
          `(() => {
            const notice = document.getElementById('extraction-notice-banner');
            const h1El = document.querySelector('#reader-blocks .cr-block-h1');
            const h2El = document.querySelector('#reader-blocks .cr-block-h2');
            return Boolean(notice?.hidden) && (h1El?.textContent ?? '').includes('Introduction to AI Agents') && (h2El?.textContent ?? '').includes('AI Agents vs. traditional chatbots');
          })()`,
          realSpSessionId,
        ),
      'Side Panel renders accessible iframe headings cleanly without cross-origin notice',
    );
    await waitFor(
      () =>
        cdp.evaluate(
          `(() => {
            const hl = document.getElementById('skills-same-frame')?.contentWindow?.CSS?.highlights;
            return hl?.get('chrome-reader-chunk')?.size >= 1 && hl?.get('chrome-reader-block')?.size >= 1;
          })()`,
          skillsTab.sessionId,
        ),
      'in-page CSS.highlights applied inside accessible embedded iframe',
    );

    // (0c) Web Component open Shadow DOM multi-heading selection via #btn-read-selection
    await cdp.evaluate(
      `(() => {
        document.getElementById('skills-same-frame').contentDocument.getSelection().removeAllRanges();
        const sr = document.getElementById('skills-wc').shadowRoot;
        const h2 = sr.getElementById('skills-shadow-h2');
        const p = sr.getElementById('skills-shadow-p');
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.setBaseAndExtent(h2.firstChild, 0, p.firstChild, 'Imagine your AI Agent is a new employee.'.length);
      })()`,
      skillsTab.sessionId,
    );
    await cdp.evaluate(`document.getElementById('btn-read-selection').click()`, realSpSessionId);
    const skillsShadowBtnState = await waitForSelectionDoc(
      skillsIframeBtnState.document.docId,
      'Imagine your AI Agent is a new employee.',
      'skills-doc Shadow DOM #btn-read-selection',
    );
    assert.equal(skillsShadowBtnState.extractionNotice ?? null, null);
    assert.deepEqual(
      skillsShadowBtnState.document.blocks.map((b) => b.kind),
      ['h2', 'p'],
    );
    const shadowH2Chunk = skillsShadowBtnState.document.chunks.find((c) => c.blockKind === 'h2');
    const shadowPChunk = skillsShadowBtnState.document.chunks.find((c) => c.blockKind === 'p');
    assert.ok(shadowH2Chunk && shadowPChunk);
    assert.ok(shadowH2Chunk.prosody.pauseAfterMs > shadowPChunk.prosody.pauseAfterMs);
    await waitFor(
      () =>
        cdp.evaluate(
          `(() => {
            const notice = document.getElementById('extraction-notice-banner');
            const h2El = document.querySelector('#reader-blocks .cr-block-h2');
            return Boolean(notice?.hidden) && (h2El?.textContent ?? '').includes('Defining AI Agents');
          })()`,
          realSpSessionId,
        ),
      'Side Panel renders Shadow DOM heading cleanly without cross-origin notice',
    );
    await waitFor(
      () =>
        cdp.evaluate(
          `(() => {
            const sr = document.getElementById('skills-wc')?.shadowRoot;
            const hl = CSS.highlights.get('chrome-reader-chunk');
            return Boolean(sr?.adoptedStyleSheets?.length >= 1) && (hl?.size ?? 0) >= 1;
          })()`,
          skillsTab.sessionId,
        ),
      'in-page CSS.highlights and adoptedStyleSheets applied inside Shadow DOM',
    );

    const harnessTab = await openAndLoadPage(`${sidePanelUrl}?e2e-harness=1`);
    const swSetup = await cdp.evaluate(
      `(async () => {
        const mod = await import(chrome.runtime.getURL('background/service-worker.js'));
        const tabs = await chrome.tabs.query({ url: ${JSON.stringify(skillsUrl)} });
        const activeTab = tabs[0];
        const frameRows = await chrome.scripting.executeScript({
          target: { tabId: activeTab.id, allFrames: true },
          func: () => location.pathname,
        });
        const embedFrame = frameRows.find((r) => r.result === '/skills-embed-frame.html');
        const wrappedScripting = {
          executeScript: async (inj) => {
            if (Array.isArray(inj?.target?.frameIds) && inj.target.frameIds.includes(999)) {
              throw new Error('Cannot access contents of url ' + JSON.stringify(${JSON.stringify(`${crossOriginBaseUrl}/cross-frame.html`)}) + '.');
            }
            return chrome.scripting.executeScript(inj);
          },
          insertCSS: (inj) => chrome.scripting.insertCSS(inj),
          removeCSS: (inj) => chrome.scripting.removeCSS(inj),
        };
        const controller = mod.createServiceWorkerController({ scripting: wrappedScripting });
        await controller.restoreSessionOnce();
        globalThis.__e2eSwSkills = {
          controller,
          activeTab,
          embedFrameId: embedFrame?.frameId ?? null,
          MENU_ID_READ_SELECTION: mod.MENU_ID_READ_SELECTION,
          MENU_ID_READ_PAGE: mod.MENU_ID_READ_PAGE,
        };
        return {
          tabId: activeTab?.id ?? null,
          tabUrl: activeTab?.url ?? null,
          embedFrameId: embedFrame?.frameId ?? null,
        };
      })()`,
      harnessTab.sessionId,
    );
    assert.equal(swSetup.tabUrl, skillsUrl);
    assert.ok(
      typeof swSetup.embedFrameId === 'number' && swSetup.embedFrameId > 0,
      `Expected positive frameId for accessible embedded iframe, got ${swSetup.embedFrameId}`,
    );

    // (i) MENU_ID_READ_SELECTION on frameId: 0 with Shadow DOM selection (heading + paragraph)
    // Re-apply Shadow DOM selection on skillsTab (earlier highlightChunk cleared native selection)
    await cdp.evaluate(
      `(() => {
        const sr = document.getElementById('skills-wc').shadowRoot;
        const h2 = sr.getElementById('skills-shadow-h2');
        const p = sr.getElementById('skills-shadow-p');
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.setBaseAndExtent(h2.firstChild, 0, p.firstChild, 'Imagine your AI Agent is a new employee.'.length);
      })()`,
      skillsTab.sessionId,
    );
    const mainSelSnap = await cdp.evaluate(
      `globalThis.__e2eSwSkills.controller.handleContextMenuClicked(
        {
          menuItemId: globalThis.__e2eSwSkills.MENU_ID_READ_SELECTION,
          selectionText: 'Defining AI Agents Imagine your AI Agent is a new employee.',
          frameId: 0
        },
        globalThis.__e2eSwSkills.activeTab
      )`,
      harnessTab.sessionId,
    );
    assert.equal(mainSelSnap.extractionError, null);
    assert.equal(mainSelSnap.extractionNotice ?? null, null);
    assert.equal(mainSelSnap.document?.sourceType, 'selection');
    assert.deepEqual(
      mainSelSnap.document?.blocks.map((b) => b.kind),
      ['h2', 'p'],
    );
    await waitFor(
      () =>
        cdp.evaluate(
          `(() => {
            const card = document.getElementById('error-card');
            const notice = document.getElementById('extraction-notice-banner');
            const badge = document.getElementById('badge-source')?.textContent ?? '';
            const text = document.getElementById('reader-blocks')?.textContent ?? '';
            const h2El = document.querySelector('#reader-blocks .cr-block-h2');
            return Boolean(card?.hidden) && Boolean(notice?.hidden) && badge === 'Selection' && (h2El?.textContent ?? '').includes('Defining AI Agents') && text.includes('Imagine your AI Agent is a new employee.') && !text.includes('Active Tab Permission Needed');
          })()`,
          realSpSessionId,
        ),
      'real Side Panel renders Shadow DOM selection with heading and without cross-origin notice',
    );

    // (i-b) MENU_ID_READ_SELECTION on accessible embedded iframe (frameId > 0) -> heading detection, pauses, highlights, NO notice
    await cdp.evaluate(
      `(() => {
        window.getSelection().removeAllRanges();
        const iframeDoc = document.getElementById('skills-same-frame').contentDocument;
        const h1 = iframeDoc.getElementById('embed-h1');
        const p2 = iframeDoc.getElementById('embed-p2');
        const sel = iframeDoc.getSelection();
        const r = iframeDoc.createRange();
        r.setStartBefore(h1);
        r.setEndAfter(p2);
        sel.removeAllRanges();
        sel.addRange(r);
      })()`,
      skillsTab.sessionId,
    );
    const embedMenuSnap = await cdp.evaluate(
      `globalThis.__e2eSwSkills.controller.handleContextMenuClicked(
        {
          menuItemId: globalThis.__e2eSwSkills.MENU_ID_READ_SELECTION,
          selectionText: 'Introduction to AI Agents An AI agent is a system that reasons and uses tools to achieve goals. AI Agents vs. traditional chatbots Traditional chatbots follow predefined rules rather than planning autonomously.',
          frameId: globalThis.__e2eSwSkills.embedFrameId
        },
        globalThis.__e2eSwSkills.activeTab
      )`,
      harnessTab.sessionId,
    );
    assert.equal(embedMenuSnap.extractionError, null);
    assert.equal(embedMenuSnap.extractionNotice ?? null, null);
    assert.deepEqual(
      embedMenuSnap.document?.blocks.map((b) => b.kind),
      ['h1', 'p', 'h2', 'p'],
    );
    await waitFor(
      () =>
        cdp.evaluate(
          `(() => {
            const hl = document.getElementById('skills-same-frame')?.contentWindow?.CSS?.highlights;
            return hl?.get('chrome-reader-chunk')?.size >= 1;
          })()`,
          skillsTab.sessionId,
        ),
      'context-menu MENU_ID_READ_SELECTION applied CSS.highlights inside accessible embedded iframe',
    );
    await waitFor(
      () =>
        cdp.evaluate(
          `(() => {
            const notice = document.getElementById('extraction-notice-banner');
            const h1El = document.querySelector('#reader-blocks .cr-block-h1');
            const h2El = document.querySelector('#reader-blocks .cr-block-h2');
            return Boolean(notice?.hidden) && (h1El?.textContent ?? '').includes('Introduction to AI Agents') && (h2El?.textContent ?? '').includes('AI Agents vs. traditional chatbots');
          })()`,
          realSpSessionId,
        ),
      'real Side Panel renders accessible iframe context-menu selection without notice',
    );

    // (ii) MENU_ID_READ_SELECTION on genuinely blocked cross-origin frameId: 999
    // Clear selections first, matching real browser state when selection is inside the cross-origin iframe
    await cdp.evaluate(
      `(() => {
        window.getSelection().removeAllRanges();
        document.getElementById('skills-same-frame')?.contentDocument?.getSelection()?.removeAllRanges();
      })()`,
      skillsTab.sessionId,
    );
    const crossSelSnap = await cdp.evaluate(
      `globalThis.__e2eSwSkills.controller.handleContextMenuClicked(
        {
          menuItemId: globalThis.__e2eSwSkills.MENU_ID_READ_SELECTION,
          selectionText: 'Cross-origin frame selected text.',
          frameId: 999
        },
        globalThis.__e2eSwSkills.activeTab
      )`,
      harnessTab.sessionId,
    );
    assert.equal(crossSelSnap.extractionError, null);
    assert.equal(crossSelSnap.document?.sourceType, 'selection');
    assert.equal(crossSelSnap.extractionNotice?.code, 'ACTIVE_TAB_REQUIRED');
    assert.match(
      crossSelSnap.document?.chunks.map((c) => c.text).join(' ') ?? '',
      /Cross-origin frame selected text\./,
    );
    await waitFor(
      () =>
        cdp.evaluate(
          `(() => {
            const card = document.getElementById('error-card');
            const notice = document.getElementById('extraction-notice-banner');
            const badge = document.getElementById('badge-source')?.textContent ?? '';
            const text = document.getElementById('reader-blocks')?.textContent ?? '';
            return Boolean(card?.hidden) && Boolean(notice && !notice.hidden) && badge === 'Selection' && text.includes('Cross-origin frame selected text.') && !text.includes('Active Tab Permission Needed');
          })()`,
          realSpSessionId,
        ),
      'real Side Panel renders cross-origin frame selection with notice and without Active Tab Permission Needed',
    );

    // (iii) MENU_ID_READ_PAGE on synthetic cross-origin frameId: 999 falls back to main frame { tabId }
    const crossPageSnap = await cdp.evaluate(
      `globalThis.__e2eSwSkills.controller.handleContextMenuClicked(
        {
          menuItemId: globalThis.__e2eSwSkills.MENU_ID_READ_PAGE,
          frameId: 999
        },
        globalThis.__e2eSwSkills.activeTab
      )`,
      harnessTab.sessionId,
    );
    assert.equal(crossPageSnap.extractionError, null);
    assert.equal(crossPageSnap.document?.sourceType, 'article');
    assert.match(
      crossPageSnap.document?.chunks.map((c) => c.text).join(' ') ?? '',
      /Authentication and authorization for AI Agents/,
    );
    await waitFor(
      () =>
        cdp.evaluate(
          `(() => {
            const card = document.getElementById('error-card');
            const badge = document.getElementById('badge-source')?.textContent ?? '';
            const text = document.getElementById('reader-blocks')?.textContent ?? '';
            return Boolean(card?.hidden) && badge === 'Article' && text.includes('Authentication and authorization for AI Agents') && !text.includes('Active Tab Permission Needed');
          })()`,
          realSpSessionId,
        ),
      'real Side Panel renders fallback article on MENU_ID_READ_PAGE without Active Tab Permission Needed',
    );

    await cdp.evaluate(
      `(async () => {
        await globalThis.__e2eSwSkills.controller.handleMessage({ target: 'background', type: 'CMD_STOP' });
        delete globalThis.__e2eSwSkills;
      })()`,
      harnessTab.sessionId,
    );
    await cdp.send('Target.closeTarget', { targetId: harnessTab.targetId });
    await cdp.send('Target.closeTarget', { targetId: skillsTab.targetId });
    console.log('[E2E] skills.google Shadow DOM + cross-origin iframe context-menu flows verified.');

    // 3f. Dedicated <ql-iframe> Shadow-DOM-hosted <iframe> E2E (zero light-DOM <iframe>s) + Retry Selection
    const skillsQlUrl = `${baseUrl}/skills-ql-iframe.html`;
    const qlTab = await openAndLoadPage(skillsQlUrl);
    await waitFor(
      () =>
        cdp.evaluate(
          `document.querySelectorAll('iframe').length === 0 && Boolean(document.getElementById('ql-lesson-frame')?.shadowRoot?.querySelector('iframe'))`,
          qlTab.sessionId,
        ),
      'skills-ql-iframe zero light-DOM iframes and open ShadowRoot iframe ready',
    );
    await cdp.send('Extensions.triggerAction', {
      id: extId,
      targetId: await findTabTargetId(skillsQlUrl),
    });
    const qlInitState = await waitFor(async () => {
      const s = await readSessionState();
      return s?.document?.url?.endsWith('/skills-ql-iframe.html') ? s : null;
    }, 'grant activeTab on skills-ql-iframe.html');

    await cdp.evaluate(`window.getSelection().removeAllRanges()`, qlTab.sessionId);
    await cdp.evaluate(`document.getElementById('btn-read-selection').click()`, realSpSessionId);

    await waitFor(
      () =>
        cdp.evaluate(
          `(() => {
            const card = document.getElementById('error-card');
            const title = document.getElementById('error-title')?.textContent ?? '';
            const body = document.getElementById('error-body')?.textContent ?? '';
            const labels = Array.from(document.querySelectorAll('#error-actions button')).map(b => b.textContent);
            return Boolean(card && !card.hidden && title === 'No Readable Content Found' && body.includes('embedded frame') && body.includes('Read selected text aloud') && labels.includes('Retry Selection') && !labels.includes('Retry Article'));
          })()`,
          realSpSessionId,
        ),
      'real Side Panel renders <ql-iframe> embedded-frame guidance and Retry Selection',
    );
    const qlSelErrState = await readSessionState();
    assert.equal(qlSelErrState?.extractionError?.code, 'EMPTY_CONTENT');

    // Clicking Retry Selection with empty selection retries mode: 'selection' (never reads whole page)
    await cdp.evaluate(
      `(() => {
        document.getElementById('error-title').textContent = '__retrying__';
        const btn = Array.from(document.querySelectorAll('#error-actions button')).find(b => b.textContent === 'Retry Selection');
        btn.click();
      })()`,
      realSpSessionId,
    );
    await waitFor(
      () =>
        cdp.evaluate(
          `(() => {
            const card = document.getElementById('error-card');
            const title = document.getElementById('error-title')?.textContent ?? '';
            const labels = Array.from(document.querySelectorAll('#error-actions button')).map(b => b.textContent);
            return Boolean(card && !card.hidden && title === 'No Readable Content Found' && labels.includes('Retry Selection') && !labels.includes('Retry Article'));
          })()`,
          realSpSessionId,
        ),
      'Retry Selection retried selection mode instead of reading whole page',
    );
    const qlAfterEmptyRetry = await readSessionState();
    assert.equal(qlAfterEmptyRetry?.extractionError?.code, 'EMPTY_CONTENT');
    assert.equal(qlAfterEmptyRetry?.document?.docId, qlInitState.document.docId);

    // Select only #ql-main-p and click Retry Selection -> extracts ONLY the selection & highlights in-page
    await cdp.evaluate(
      `(() => {
        const p = document.getElementById('ql-main-p');
        const sel = window.getSelection();
        const r = document.createRange();
        r.selectNodeContents(p);
        sel.removeAllRanges();
        sel.addRange(r);
      })()`,
      qlTab.sessionId,
    );
    await cdp.evaluate(
      `Array.from(document.querySelectorAll('#error-actions button')).find(b => b.textContent === 'Retry Selection').click()`,
      realSpSessionId,
    );
    const qlRetrySelectedState = await waitForSelectionDoc(
      qlInitState.document.docId,
      'Light DOM lesson summary outside the embedded frame.',
      'skills-ql-iframe Retry Selection with main-frame selection',
    );
    assert.ok(
      !qlRetrySelectedState.document.chunks
        .map((c) => c.text)
        .join(' ')
        .includes('QL Embedded Lesson'),
      'Retry Selection must not read unselected heading from full page',
    );
    await waitFor(
      () =>
        cdp.evaluate(
          `CSS.highlights.get('chrome-reader-chunk')?.size === 1`,
          qlTab.sessionId,
        ),
      'skills-ql-iframe Retry Selection applied in-page CSS.highlights',
    );
    await cdp.send('Target.closeTarget', { targetId: qlTab.targetId });
    console.log('[E2E] <ql-iframe> Shadow-DOM iframe guidance and Retry Selection verified.');

    // Switch back to /article.html and re-extract so the rich 11-chunk article is active for step 4
    await cdp.send('Target.activateTarget', { targetId: articleTab.targetId });
    await cdp.send('Extensions.triggerAction', {
      id: extId,
      targetId: await findTabTargetId(articleUrl),
    });
    const reloadedArticleState = await waitFor(async () => {
      const s = await readSessionState();
      return s?.document?.url?.endsWith('/article.html') &&
        s?.document?.docId !== firstReloadedArticle.document.docId
        ? s
        : null;
    }, 're-load article.html');

    // Ensure offscreen target is attached
    await waitFor(
      () =>
        [...targets.values()].find(
          (t) =>
            t.url === `chrome-extension://${extId}/offscreen/offscreen.html` &&
            sessionsByTargetId.has(t.targetId),
        ),
      'offscreen target',
    );

    // 4. Open Side Panel UI tab
    let spTab = await openAndLoadPage(sidePanelUrl);

    await waitFor(
      () =>
        cdp.evaluate(
          `document.querySelectorAll('#reader-blocks .cr-chunk').length >= 6`,
          spTab.sessionId,
        ),
      'Side Panel rendered document chunks',
    );

    const spVersionCheck = await cdp.evaluate(
      `(() => {
        const el = document.getElementById('app-version');
        if (!el) return null;
        const rect = el.getBoundingClientRect();
        return {
          text: el.textContent?.trim() ?? '',
          visible: rect.width > 0 && rect.height > 0 && getComputedStyle(el).display !== 'none',
        };
      })()`,
      spTab.sessionId,
    );
    assert.deepEqual(spVersionCheck, {
      text: expectedVersionLabel,
      visible: true,
    });

    // Verify API key / fallback UI elements are completely removed
    const removedElementsCheck = await cdp.evaluate(
      `({
        cloudKey: document.getElementById('setting-cloud-key'),
        geminiKey: document.getElementById('setting-gemini-key'),
        engineMode: document.getElementById('setting-engine-mode'),
        fallbackBanner: document.getElementById('fallback-banner'),
        badgeEngine: document.getElementById('badge-engine')
      })`,
      spTab.sessionId,
    );
    assert.deepEqual(removedElementsCheck, {
      cloudKey: null,
      geminiKey: null,
      engineMode: null,
      fallbackBanner: null,
      badgeEngine: null,
    });

    // 4a. Dark/light theme toggle & persistence across page reload
    const themeBefore = await cdp.evaluate(
      `document.documentElement.dataset.theme`,
      spTab.sessionId,
    );
    await cdp.evaluate(`document.getElementById('btn-toggle-theme').click()`, spTab.sessionId);
    const expectedTheme = themeBefore === 'dark' ? 'light' : 'dark';
    await waitFor(
      () =>
        cdp.evaluate(
          `document.documentElement.dataset.theme === ${JSON.stringify(expectedTheme)}`,
          spTab.sessionId,
        ),
      'theme toggle in DOM',
    );

    await waitFor(
      () =>
        cdp.evaluate(
          `chrome.storage.local.get(${JSON.stringify(SETTINGS_STORAGE_KEY)}).then(r => r[${JSON.stringify(SETTINGS_STORAGE_KEY)}]?.theme === ${JSON.stringify(expectedTheme)})`,
          spTab.sessionId,
        ),
      'theme saved in chrome.storage.local',
    );

    await cdp.send('Page.reload', {}, spTab.sessionId);
    await waitFor(
      () =>
        cdp.evaluate(
          `document.readyState === 'complete' && document.querySelectorAll('#reader-blocks .cr-chunk').length >= 6`,
          spTab.sessionId,
        ),
      'Side Panel reload after theme toggle',
    );
    const themeAfterReload = await cdp.evaluate(
      `document.documentElement.dataset.theme`,
      spTab.sessionId,
    );
    assert.equal(themeAfterReload, expectedTheme);
    console.log(`[E2E] Theme persistence verified across reload (${themeAfterReload}).`);

    // 4b. Start playback from chunk 0 under built-in Web Speech
    await cdp.evaluate(`document.getElementById('btn-stop').click()`, spTab.sessionId);
    await waitFor(
      () =>
        cdp.evaluate(
          `document.getElementById('btn-play-pause').textContent.includes('Play')`,
          spTab.sessionId,
        ),
      'stopped before play',
    );
    await cdp.evaluate(`document.getElementById('btn-play-pause').click()`, spTab.sessionId);

    await waitFor(
      () =>
        cdp.evaluate(
          `document.getElementById('btn-play-pause').textContent.includes('Pause')`,
          spTab.sessionId,
        ),
      'Web Speech playback started in Side Panel',
    );
    await waitFor(
      () =>
        cdp.evaluate(
          `CSS.highlights.get('chrome-reader-chunk')?.size === 1 && CSS.highlights.get('chrome-reader-block')?.size === 1`,
          articleTab.sessionId,
        ),
      'in-page CSS.highlights applied on articleTab on play',
    );
    const initialHighlightCheck = await cdp.evaluate(
      `(() => {
        const hl = CSS.highlights.get('chrome-reader-chunk');
        const range = hl ? Array.from(hl)[0] : null;
        return {
          text: range ? range.toString().replace(/\\s+/g, ' ').trim() : '',
          markCount: document.querySelectorAll('mark').length,
        };
      })()`,
      articleTab.sessionId,
    );
    assert.ok(initialHighlightCheck.text.length > 0, 'Expected non-empty in-page chunk highlight');
    assert.equal(initialHighlightCheck.markCount, 0, 'In-page highlight must not inject <mark> elements');
    console.log(`[E2E] Built-in Web Speech playback and in-page CSS.highlights started cleanly ("${initialHighlightCheck.text}").`);

    // Pause -> Resume
    await cdp.evaluate(`document.getElementById('btn-play-pause').click()`, spTab.sessionId);
    await waitFor(
      () =>
        cdp.evaluate(
          `document.getElementById('btn-play-pause').textContent.includes('Resume')`,
          spTab.sessionId,
        ),
      'playback paused',
    );
    await cdp.evaluate(`document.getElementById('btn-play-pause').click()`, spTab.sessionId);
    await waitFor(
      () =>
        cdp.evaluate(
          `document.getElementById('btn-play-pause').textContent.includes('Pause')`,
          spTab.sessionId,
        ),
      'playback resumed',
    );

    // Speed change to 1.10x via + step, then 1.50x via preset button
    await cdp.evaluate(
      `document.getElementById('btn-speed-up').click()`,
      spTab.sessionId,
    );
    await waitFor(
      () =>
        cdp.evaluate(
          `document.getElementById('speed-label').textContent === '1.10x' && document.querySelector('.cr-speed-preset[data-speed="1.1"]')?.classList.contains('is-active')`,
          spTab.sessionId,
        ),
      'speed updated to 1.10x',
    );

    await cdp.evaluate(
      `document.querySelector('.cr-speed-preset[data-speed="1.5"]').click()`,
      spTab.sessionId,
    );
    await waitFor(
      () =>
        cdp.evaluate(
          `document.getElementById('speed-label').textContent === '1.50x' && document.querySelector('.cr-speed-preset[data-speed="1.5"]')?.classList.contains('is-active')`,
          spTab.sessionId,
        ),
      'speed updated to 1.50x',
    );

    // Next Sentence -> advances active chunk & verifies stripped URL + [12, 14] sentence highlights in-page
    await cdp.evaluate(`document.querySelector('#reader-blocks [data-block-id="blk_1"]').click()`, spTab.sessionId);
    await waitFor(
      () =>
        cdp.evaluate(
          `document.querySelector('[data-active-block="true"]')?.getAttribute('data-block-id') === 'blk_1'`,
          spTab.sessionId,
        ),
      'jumped to blk_1',
    );
    const chunkBeforeNext = await cdp.evaluate(
      `Number(document.querySelector('.cr-chunk.is-active')?.getAttribute('data-chunk-index'))`,
      spTab.sessionId,
    );
    await cdp.evaluate(`document.getElementById('btn-next-sent').click()`, spTab.sessionId);
    await waitFor(
      () =>
        cdp.evaluate(
          `Number(document.querySelector('.cr-chunk.is-active')?.getAttribute('data-chunk-index')) > ${chunkBeforeNext}`,
          spTab.sessionId,
        ),
      'Next Sentence chunk advance',
    );
    await waitFor(
      () =>
        cdp.evaluate(
          `(() => {
            const hl = CSS.highlights.get('chrome-reader-chunk');
            const range = hl ? Array.from(hl)[0] : null;
            const txt = range ? range.toString().replace(/\\s+/g, ' ').trim() : '';
            return txt.includes('Visit') && txt.includes('raw reference logs');
          })()`,
          articleTab.sessionId,
        ),
      'in-page CSS.highlights matched sentence with stripped URL and citations',
    );

    // Next Paragraph -> advances active block
    const blockBeforeNextPara = await cdp.evaluate(
      `document.querySelector('[data-active-block="true"]')?.getAttribute('data-block-id')`,
      spTab.sessionId,
    );
    await cdp.evaluate(`document.getElementById('btn-next-para').click()`, spTab.sessionId);
    await waitFor(
      () =>
        cdp.evaluate(
          `(() => {
            const b = document.querySelector('[data-active-block="true"]')?.getAttribute('data-block-id');
            return b && b !== ${JSON.stringify(blockBeforeNextPara)};
          })()`,
          spTab.sessionId,
        ),
      'Next Paragraph block advance',
    );

    // Outline jump to second heading (h2)
    await cdp.evaluate(`document.getElementById('btn-toggle-outline').click()`, spTab.sessionId);
    const h2OutlineBlockId = await cdp.evaluate(
      `(() => {
        const btns = Array.from(document.querySelectorAll('.cr-outline-item'));
        const target = btns[1] || btns[0];
        const bid = target.getAttribute('data-block-id');
        target.click();
        return bid;
      })()`,
      spTab.sessionId,
    );
    await waitFor(
      () =>
        cdp.evaluate(
          `document.querySelector('[data-active-block="true"]')?.getAttribute('data-block-id') === ${JSON.stringify(h2OutlineBlockId)}`,
          spTab.sessionId,
        ),
      'Outline jump synced active block',
    );
    await waitFor(
      () =>
        cdp.evaluate(
          `(() => {
            const hl = CSS.highlights.get('chrome-reader-chunk');
            const range = hl ? Array.from(hl)[0] : null;
            return (range?.toString() ?? '').includes('Section Two: Hybrid Buffering');
          })()`,
          articleTab.sessionId,
        ),
      'Outline jump synced in-page CSS.highlights to h2',
    );

    // Toggle #setting-page-highlight OFF -> clears in-page CSS.highlights; toggle ON -> restores it
    await cdp.evaluate(`document.getElementById('btn-toggle-settings').click()`, spTab.sessionId);
    await cdp.evaluate(`document.getElementById('setting-page-highlight').click()`, spTab.sessionId);
    await waitFor(
      () =>
        cdp.evaluate(
          `!CSS.highlights.has('chrome-reader-chunk') && !CSS.highlights.has('chrome-reader-block')`,
          articleTab.sessionId,
        ),
      'toggling pageHighlight OFF cleared in-page CSS.highlights',
    );
    await cdp.evaluate(`document.getElementById('setting-page-highlight').click()`, spTab.sessionId);
    await waitFor(
      () =>
        cdp.evaluate(
          `CSS.highlights.get('chrome-reader-chunk')?.size === 1`,
          articleTab.sessionId,
        ),
      'toggling pageHighlight ON restored in-page CSS.highlights',
    );
    await cdp.evaluate(`document.getElementById('btn-close-settings').click()`, spTab.sessionId);

    // Stop clears in-page CSS.highlights, then jump restores playback flow
    await cdp.evaluate(`document.getElementById('btn-stop').click()`, spTab.sessionId);
    await waitFor(
      () =>
        cdp.evaluate(
          `!CSS.highlights.has('chrome-reader-chunk') && !CSS.highlights.has('chrome-reader-block')`,
          articleTab.sessionId,
        ),
      'Stop cleared in-page CSS.highlights',
    );
    await cdp.evaluate(
      `document.querySelector('#reader-blocks [data-block-id="${h2OutlineBlockId}"]').click()`,
      spTab.sessionId,
    );
    await waitFor(
      () =>
        cdp.evaluate(
          `document.querySelector('[data-active-block="true"]')?.getAttribute('data-block-id') === ${JSON.stringify(h2OutlineBlockId)}`,
          spTab.sessionId,
        ),
      're-jumped to h2 after stop highlight check',
    );

    // Click-any-paragraph jump (last paragraph / blockquote)
    const clickedBlockId = await cdp.evaluate(
      `(() => {
        const blocks = Array.from(document.querySelectorAll('#reader-blocks [data-block-id]'));
        const target = blocks[blocks.length - 1];
        const bid = target.getAttribute('data-block-id');
        target.click();
        return bid;
      })()`,
      spTab.sessionId,
    );
    await waitFor(
      () =>
        cdp.evaluate(
          `document.querySelector('[data-active-block="true"]')?.getAttribute('data-block-id') === ${JSON.stringify(clickedBlockId)}`,
          spTab.sessionId,
        ),
      'Click paragraph jump synced active block',
    );

    const progressSnapshot = await cdp.evaluate(
      `({
        counter: document.getElementById('chunk-counter').textContent,
        ariaNow: Number(document.getElementById('progress-bar-track').getAttribute('aria-valuenow')),
        remaining: document.getElementById('time-remaining').textContent
      })`,
      spTab.sessionId,
    );
    assert.ok(progressSnapshot.ariaNow > 0, `Expected progress > 0, got ${progressSnapshot.ariaNow}`);

    // 4c. Continuity across closing and reopening Side Panel tab
    // Jump back to h2 so playback stays active across Side Panel close/reopen
    await cdp.evaluate(
      `document.querySelector('#reader-blocks [data-block-id="${h2OutlineBlockId}"]').click()`,
      spTab.sessionId,
    );
    await waitFor(
      () =>
        cdp.evaluate(
          `document.querySelector('[data-active-block="true"]')?.getAttribute('data-block-id') === ${JSON.stringify(h2OutlineBlockId)}`,
          spTab.sessionId,
        ),
      'jumped to h2 before Side Panel close',
    );
    await cdp.send('Target.closeTarget', { targetId: spTab.targetId });
    await new Promise((r) => setTimeout(r, 300));
    const stateWhilePanelClosed = await readSessionState();
    assert.equal(
      stateWhilePanelClosed?.playback?.docId,
      reloadedArticleState.document.docId,
      'Playback state persisted while Side Panel closed',
    );
    assert.ok(
      stateWhilePanelClosed?.playback?.status === 'playing' ||
        stateWhilePanelClosed?.playback?.status === 'loading' ||
        stateWhilePanelClosed?.playback?.status === 'completed',
      `Unexpected status while Side Panel closed: ${stateWhilePanelClosed?.playback?.status}`,
    );

    spTab = await openAndLoadPage(sidePanelUrl);
    await waitFor(
      () =>
        cdp.evaluate(
          `document.querySelectorAll('#reader-blocks .cr-chunk').length >= 6 && document.querySelector('[data-active-block="true"]') !== null`,
          spTab.sessionId,
        ),
      'Side Panel rehydrated after reopen',
    );

    // 4d. Rehydration after closing/respawning offscreen document while paused
    // Jump to chunk >= 2 (h2) and pause
    await cdp.evaluate(
      `(() => {
        const b = document.querySelector('#reader-blocks [data-block-id="${h2OutlineBlockId}"]');
        b.click();
      })()`,
      spTab.sessionId,
    );
    await waitFor(
      () =>
        cdp.evaluate(
          `document.querySelector('[data-active-block="true"]')?.getAttribute('data-block-id') === ${JSON.stringify(h2OutlineBlockId)}`,
          spTab.sessionId,
        ),
      'jumped before offscreen close',
    );
    await cdp.evaluate(`document.getElementById('btn-play-pause').click()`, spTab.sessionId);
    await waitFor(
      () =>
        cdp.evaluate(
          `document.getElementById('btn-play-pause').textContent.includes('Resume')`,
          spTab.sessionId,
        ),
      'paused before closing offscreen',
    );
    const pausedChunkBeforeKill = await cdp.evaluate(
      `Number(document.querySelector('.cr-chunk.is-active')?.getAttribute('data-chunk-index'))`,
      spTab.sessionId,
    );
    assert.ok(pausedChunkBeforeKill >= 1);

    const offscreenBeforeKill = [...targets.values()].find(
      (t) => t.url === `chrome-extension://${extId}/offscreen/offscreen.html`,
    );
    assert.ok(offscreenBeforeKill, 'Expected active offscreen target before kill');
    await cdp.send('Target.closeTarget', { targetId: offscreenBeforeKill.targetId });
    await waitFor(
      () =>
        ![...targets.values()].some(
          (t) => t.url === `chrome-extension://${extId}/offscreen/offscreen.html`,
        ),
      'offscreen target destroyed',
    );

    // Click Resume -> service worker respawns offscreen & rehydrates at pausedChunkBeforeKill
    await cdp.evaluate(`document.getElementById('btn-play-pause').click()`, spTab.sessionId);
    const respawnedOffscreen = await waitFor(
      () =>
        [...targets.values()].find(
          (t) =>
            t.url === `chrome-extension://${extId}/offscreen/offscreen.html` &&
            sessionsByTargetId.has(t.targetId),
        ),
      'offscreen respawned after resume',
    );
    const respawnedOffscreenSession = sessionsByTargetId.get(respawnedOffscreen.targetId);
    await waitFor(
      () =>
        cdp.evaluate(
          `document.getElementById('btn-play-pause').textContent.includes('Pause') && Number(document.querySelector('.cr-chunk.is-active')?.getAttribute('data-chunk-index')) >= ${pausedChunkBeforeKill}`,
          spTab.sessionId,
        ),
      'playback resumed from saved chunk after offscreen restart',
    );
    await waitFor(
      () =>
        cdp.evaluate(
          `Array.isArray(globalThis.__mockSpokenTexts) && globalThis.__mockSpokenTexts.some(t => t.includes('Section Two: Hybrid Buffering'))`,
          respawnedOffscreenSession,
        ),
      'respawned offscreen resumed Web Speech at saved heading chunk',
    ).catch(async (err) => {
      const diag = await cdp
        .evaluate(
          `({ installed: globalThis.__crMockWebSpeechInstalled ?? false, spoken: globalThis.__mockSpokenTexts ?? null })`,
          respawnedOffscreenSession,
        )
        .catch(() => null);
      throw new Error(`${err.message}; diag=${JSON.stringify(diag)}`);
    });
    console.log(`[E2E] Offscreen restart rehydration verified at chunk ${pausedChunkBeforeKill}.`);

    assert.equal(
      extensionExceptions.length,
      0,
      `Uncaught extension exceptions encountered:\n${extensionExceptions.join('\n')}`,
    );
    console.log('[E2E] All Chrome 158 MV3 E2E checks passed cleanly!');
  } finally {
    cdp?.close();
    if (chromeProc && !chromeProc.killed) {
      chromeProc.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 300));
      if (!chromeProc.killed) {
        chromeProc.kill('SIGKILL');
      }
    }
    await new Promise((resolve) => server.close(() => resolve()));
    await new Promise((resolve) => crossServer.close(() => resolve()));
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
}

runE2E().catch((err) => {
  console.error('[E2E FAILED]', err);
  process.exit(1);
});
