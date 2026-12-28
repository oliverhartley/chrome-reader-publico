import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';

import {
  createDesktopHost,
  isSsoOrLoginPage,
  normalizeInputUrl,
} from '../../src/desktop/desktop-host.js';
import { createDesktopAppController } from '../../src/desktop/desktop.js';
import {
  createBrowserFallbackBridge,
  createDesktopBridge,
  createDesktopStorageArea,
  createNativeMacBridge,
  encodeBytesToBase64,
  type BridgeWindowLike,
  type DesktopBridge,
  type DesktopBridgeEvent,
  type DesktopBrowserCapture,
  type DesktopClipboardData,
  type DesktopFetchResult,
  type DesktopOpenedFile,
  type DesktopSpeechSpeakParams,
} from '../../src/desktop/native-bridge.js';
import { NativeMacSpeechDriver } from '../../src/desktop/native-speech-driver.js';
import { extractDesktopPdfFromBytes } from '../../src/desktop/pdf-loader.js';
import type { PdfGetDocumentDeps } from '../../src/extraction/pdf-extractor.js';
import { DEFAULT_SETTINGS, MAX_PDF_BYTES } from '../../src/shared/constants.js';
import { createSettingsStore } from '../../src/shared/storage.js';
import type { PlaybackState, VoiceInfo } from '../../src/shared/types.js';
import { createInitialUiState, reduceUiState } from '../../src/sidepanel/ui-state.js';
import { SpeechEngine } from '../../src/tts/speech-engine.js';
import type { WebSpeechDriverLike } from '../../src/tts/tts-types.js';
import { generateEmptyScannedPdf, generateSamplePdf } from '../fixtures/generate-sample-pdf.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '../..');
const FIXTURES_DIR = path.join(ROOT_DIR, 'tests', 'fixtures');
const require = createRequire(import.meta.url);

function readFixture(name: string): string {
  return fs.readFileSync(path.join(FIXTURES_DIR, name), 'utf8');
}

function createLegacyPdfDeps(): PdfGetDocumentDeps {
  return {
    getDocument: (opts) =>
      pdfjsLib.getDocument({
        data: opts.data,
        disableFontFace: opts.disableFontFace ?? true,
        isEvalSupported: opts.isEvalSupported ?? false,
        verbosity: opts.verbosity ?? 0,
      }) as unknown as PdfGetDocumentDeps extends {
        getDocument: (o: never) => infer R;
      }
        ? R
        : never,
  };
}

function createMockNativeBridgeHarness(opts: {
  voices?: VoiceInfo[];
  fetchHandler?: (url: string) => Promise<DesktopFetchResult>;
  clipboardHandler?: () => Promise<DesktopClipboardData>;
  captureHandler?: () => Promise<DesktopBrowserCapture>;
  openFileHandler?: () => Promise<DesktopOpenedFile | null>;
  initialStorage?: Record<string, unknown>;
  autoEndSpeech?: boolean;
} = {}): {
  bridge: DesktopBridge;
  win: BridgeWindowLike;
  storageData: Record<string, unknown>;
  speakCalls: DesktopSpeechSpeakParams[];
  stopCalls: number;
  emitEvent: (ev: DesktopBridgeEvent) => void;
} {
  const storageData: Record<string, unknown> = structuredClone(opts.initialStorage ?? {});
  const speakCalls: DesktopSpeechSpeakParams[] = [];
  let stopCalls = 0;
  let activeUtteranceId: string | null = null;
  const voices: VoiceInfo[] = opts.voices ?? [
    {
      id: 'com.apple.voice.compact.en-US.Samantha',
      name: 'Samantha',
      lang: 'en-US',
      engine: 'web-speech',
      qualityScore: 70,
      supportsSsmlProsody: false,
      supportsSsmlEmphasis: false,
    },
    {
      id: 'com.apple.voice.compact.es-ES.Monica',
      name: 'Mónica',
      lang: 'es-ES',
      engine: 'web-speech',
      qualityScore: 70,
      supportsSsmlProsody: false,
      supportsSsmlEmphasis: false,
    },
    {
      id: 'com.apple.voice.compact.ja-JP.Kyoko',
      name: 'Kyoko',
      lang: 'ja-JP',
      engine: 'web-speech',
      qualityScore: 70,
      supportsSsmlProsody: false,
      supportsSsmlEmphasis: false,
    },
  ];

  const win: BridgeWindowLike = {
    webkit: {
      messageHandlers: {
        chromeReader: {
          postMessage(rawPayload: unknown) {
            const req = JSON.parse(String(rawPayload)) as {
              id: string;
              method: string;
              params: Record<string, unknown>;
            };
            queueMicrotask(() => {
              void handleRpc(req);
            });
          },
        },
      },
    },
  };

  async function handleRpc(req: {
    id: string;
    method: string;
    params: Record<string, unknown>;
  }): Promise<void> {
    const replyOk = (result: unknown) => {
      win.__crBridgeReceive?.({ id: req.id, ok: true, result });
    };
    const replyErr = (error: string) => {
      win.__crBridgeReceive?.({ id: req.id, ok: false, error });
    };

    try {
      switch (req.method) {
        case 'appReady':
          replyOk({ version: '1.1.3', platform: 'macos-native' });
          break;
        case 'listVoices':
          replyOk(voices);
          break;
        case 'storageGet': {
          const keys = req.params.keys as string | string[] | null | undefined;
          if (keys == null) {
            replyOk(structuredClone(storageData));
          } else {
            const list = Array.isArray(keys) ? keys : [keys];
            const out: Record<string, unknown> = {};
            for (const k of list) {
              if (k in storageData) {
                out[k] = structuredClone(storageData[k]);
              }
            }
            replyOk(out);
          }
          break;
        }
        case 'storageSet': {
          const items = (req.params.items ?? {}) as Record<string, unknown>;
          for (const [k, v] of Object.entries(items)) {
            storageData[k] = structuredClone(v);
          }
          replyOk({ ok: true });
          break;
        }
        case 'fetchUrl': {
          const url = String(req.params.url ?? '');
          if (opts.fetchHandler) {
            replyOk(await opts.fetchHandler(url));
          } else {
            replyOk({
              ok: false,
              status: 404,
              url,
              contentType: 'text/plain',
              isBase64: false,
              body: 'Not found',
              error: 'HTTP 404',
            });
          }
          break;
        }
        case 'readClipboard':
          replyOk(
            opts.clipboardHandler
              ? await opts.clipboardHandler()
              : { text: '' },
          );
          break;
        case 'captureActiveBrowser':
          replyOk(
            opts.captureHandler
              ? await opts.captureHandler()
              : { browser: 'Google Chrome', url: '', title: '', error: 'No active tab' },
          );
          break;
        case 'openFileDialog':
          replyOk(opts.openFileHandler ? await opts.openFileHandler() : null);
          break;
        case 'speak': {
          const params = req.params as unknown as DesktopSpeechSpeakParams;
          speakCalls.push(params);
          activeUtteranceId = params.utteranceId;
          replyOk({ started: true });
          win.__crBridgeEvent?.({ type: 'speech:start', utteranceId: params.utteranceId });
          if (opts.autoEndSpeech !== false) {
            setTimeout(() => {
              if (activeUtteranceId === params.utteranceId) {
                activeUtteranceId = null;
                win.__crBridgeEvent?.({ type: 'speech:end', utteranceId: params.utteranceId });
              }
            }, 5);
          }
          break;
        }
        case 'stopSpeech': {
          stopCalls += 1;
          const prev = activeUtteranceId;
          activeUtteranceId = null;
          if (prev) {
            win.__crBridgeEvent?.({ type: 'speech:cancel', utteranceId: prev });
          }
          replyOk({ stopped: true });
          break;
        }
        default:
          replyErr(`Unknown method ${req.method}`);
      }
    } catch (err) {
      replyErr(err instanceof Error ? err.message : String(err));
    }
  }

  const bridge = createNativeMacBridge({ windowObj: win, defaultTimeoutMs: 5000 });
  return {
    bridge,
    win,
    storageData,
    speakCalls,
    get stopCalls() {
      return stopCalls;
    },
    emitEvent: (ev: DesktopBridgeEvent) => {
      win.__crBridgeEvent?.(ev);
    },
  };
}

describe('Desktop Host Extraction, Bridge, Storage & Speech Wiring (desktop-host.ts)', () => {
  it('normalizes input URLs and detects SSO / login pages cleanly', () => {
    assert.equal(normalizeInputUrl(''), '');
    assert.equal(normalizeInputUrl('example.com/article'), 'https://example.com/article');
    assert.equal(normalizeInputUrl('http://localhost:8080/doc'), 'http://localhost:8080/doc');
    assert.equal(normalizeInputUrl('https://docs.google.com/document/d/123/edit'), 'https://docs.google.com/document/d/123/edit');

    assert.equal(isSsoOrLoginPage('https://accounts.google.com/v3/signin', '<html></html>'), true);
    assert.equal(isSsoOrLoginPage('https://login.microsoftonline.com/', '<html></html>'), true);
    assert.equal(
      isSsoOrLoginPage('https://example.com', '<form action="/ServiceLogin"><input type="password"/></form>'),
      true,
    );
    assert.equal(isSsoOrLoginPage('https://example.com/post', '<article><p>Public article</p></article>'), false);
  });

  it('extracts web articles via Readability over article.html and Google Docs (public export + auth-wall guidance)', async () => {
    const articleHtml = readFixture('article.html');
    const gdocsExportHtml = readFixture('gdocs-export.html');

    const harness = createMockNativeBridgeHarness({
      fetchHandler: async (url) => {
        if (url === 'https://example.com/article') {
          return {
            ok: true,
            status: 200,
            url,
            contentType: 'text/html; charset=utf-8',
            isBase64: false,
            body: articleHtml,
          };
        }
        if (url === 'https://docs.google.com/document/d/public123/export?format=html') {
          return {
            ok: true,
            status: 200,
            url,
            contentType: 'text/html; charset=utf-8',
            isBase64: false,
            body: gdocsExportHtml,
          };
        }
        if (url.startsWith('https://docs.google.com/document/d/private999/')) {
          return {
            ok: true,
            status: 200,
            url: 'https://accounts.google.com/v3/signin/identifier',
            contentType: 'text/html',
            isBase64: false,
            body: '<html><head><title>Sign in - Google Accounts</title></head><body>ServiceLogin</body></html>',
          };
        }
        return {
          ok: false,
          status: 404,
          url,
          contentType: 'text/plain',
          isBase64: false,
          body: 'Not Found',
        };
      },
    });

    const host = createDesktopHost({
      bridge: harness.bridge,
      parseHtml: (html, url) => new JSDOM(html, { url }).window.document,
      sleep: async () => true,
    });
    await host.init();

    // 1. Web article URL extraction
    const articleDoc = await host.readUrl('example.com/article', { autoPlay: false });
    assert.ok(articleDoc);
    assert.equal(articleDoc.sourceType, 'article');
    assert.equal(
      articleDoc.title,
      'Understanding Structure-Aware Web Reading — Tech Journal',
    );
    assert.equal(articleDoc.blocks[0].text, 'Understanding Structure-Aware Web Reading');
    assert.equal(articleDoc.byline, 'Ada Lovelace');
    const articleText = articleDoc.chunks.map((c) => c.text).join('\n');
    assert.ok(articleText.includes('HTTP'));
    assert.ok(articleText.includes('[emphasis added]'));
    assert.equal(articleText.includes('Accept all cookies'), false);
    assert.equal(articleText.includes('Related Articles'), false);
    assert.equal(articleText.includes('ignoredCodeBlock'), false);
    assert.equal(articleText.includes('https://'), false);
    assert.equal(articleText.includes('[1]'), false);

    // 2. Public Google Docs HTML export extraction (comment threads stripped)
    const gdocsDoc = await host.readUrl('https://docs.google.com/document/d/public123/edit', {
      autoPlay: false,
    });
    assert.ok(gdocsDoc);
    assert.equal(gdocsDoc.sourceType, 'gdocs');
    assert.equal(gdocsDoc.title, 'Quarterly Architecture Review');
    assert.equal(gdocsDoc.blocks[0].kind, 'h1');
    assert.equal(gdocsDoc.blocks[1].kind, 'h2');
    const gdocsText = gdocsDoc.chunks.map((c) => c.text).join('\n');
    assert.ok(gdocsText.includes('Google Docs HTML export preserves semantic headings'));
    assert.equal(gdocsText.includes('Reviewer comment'), false);
    assert.equal(gdocsText.includes('Second reviewer note'), false);

    // 3. Private Google Doc redirected to login -> actionable GDOCS_EXPORT_FORBIDDEN guidance
    const privDoc = await host.readUrl('https://docs.google.com/document/d/private999/edit', {
      autoPlay: false,
    });
    assert.equal(privDoc, null);
    const errSnap = host.getSnapshot();
    assert.equal(errSnap.extractionError?.code, 'GDOCS_EXPORT_FORBIDDEN');
    assert.match(errSnap.extractionError?.message ?? '', /Read Clipboard/i);
    assert.match(errSnap.extractionError?.message ?? '', /Capture Browser/i);
  });

  it('extracts multi-page two-column PDFs cleanly and rejects empty or oversized PDFs', async () => {
    const samplePdfBytes = await generateSamplePdf();
    const emptyPdfBytes = await generateEmptyScannedPdf();
    const pdfDeps = createLegacyPdfDeps();

    // Direct pdf-loader edge checks
    const zeroRes = await extractDesktopPdfFromBytes(new Uint8Array(0), 'zero.pdf', 'file:///zero.pdf', pdfDeps);
    assert.equal(zeroRes.kind, 'error');
    if (zeroRes.kind === 'error') {
      assert.equal(zeroRes.errorCode, 'PDF_EMPTY');
    }

    const oversizedBytes = new Uint8Array(MAX_PDF_BYTES + 1);
    const bigRes = await extractDesktopPdfFromBytes(oversizedBytes, 'huge.pdf', 'file:///huge.pdf', pdfDeps);
    assert.equal(bigRes.kind, 'error');
    if (bigRes.kind === 'error') {
      assert.equal(bigRes.errorCode, 'PDF_TOO_LARGE');
    }

    const harness = createMockNativeBridgeHarness();
    const host = createDesktopHost({
      bridge: harness.bridge,
      pdfDeps,
      parseHtml: (html, url) => new JSDOM(html, { url }).window.document,
      sleep: async () => true,
    });
    await host.init();

    const pdfDoc = await host.loadRawFile('architecture-report.pdf', samplePdfBytes, 'application/pdf', {
      autoPlay: false,
    });
    assert.ok(pdfDoc);
    assert.equal(pdfDoc.sourceType, 'pdf');
    const joined = pdfDoc.blocks.map((b) => b.text).join('\n');

    const leftIdx = joined.indexOf('LEFT_COL_START');
    const rightIdx = joined.indexOf('RIGHT_COL_START');
    const postIdx = joined.indexOf('POST_COL_BODY');
    assert.ok(leftIdx !== -1 && rightIdx !== -1 && postIdx !== -1);
    assert.ok(leftIdx < rightIdx && rightIdx < postIdx, 'Expected left col -> right col -> post col');
    assert.ok(joined.includes('architecture'));
    assert.ok(joined.includes('42'));
    assert.ok(joined.includes('99'));
    assert.equal(joined.includes('Page 1 of 3'), false);
    assert.equal(joined.includes('Confidential Draft'), false);
    assert.equal(joined.includes('https://'), false);

    // Empty scanned PDF produces PDF_EMPTY error
    const emptyLoad = await host.loadPdfBytes(emptyPdfBytes, 'scan.pdf', 'file:///scan.pdf', {
      autoPlay: false,
    });
    assert.equal(emptyLoad, null);
    assert.equal(host.getSnapshot().extractionError?.code, 'PDF_EMPTY');
  });

  it('supports clipboard rich HTML/plain capture, active browser capture states, and StorageArea settings persistence', async () => {
    let clipboardPayload: DesktopClipboardData = {
      text: 'Plain fallback text',
      html: `<!doctype html><html lang="en"><body>
        <nav>Navbar ignored</nav>
        <h1>Copied Spec</h1>
        <p>Rich clipboard paragraph preserves structure and strips citations [2].</p>
        <ul><li>Bullet alpha</li><li>Bullet beta</li></ul>
      </body></html>`,
    };
    let capturePayload: DesktopBrowserCapture = {
      browser: 'Google Chrome',
      url: 'https://corp.example.com/private-doc',
      title: 'Private Corp Doc',
      selectionText: '# Selected Heading\n\nHighlighted selection from authenticated tab [1].',
    };

    const sharedStorage: Record<string, unknown> = {};
    const harness1 = createMockNativeBridgeHarness({
      initialStorage: sharedStorage,
      clipboardHandler: async () => clipboardPayload,
      captureHandler: async () => capturePayload,
    });

    const host1 = createDesktopHost({
      bridge: harness1.bridge,
      parseHtml: (html, url) => new JSDOM(html, { url }).window.document,
      sleep: async () => true,
    });
    await host1.init();

    // 1. Rich HTML clipboard extraction
    const clipDoc = await host1.readClipboard({ autoPlay: false });
    assert.ok(clipDoc);
    assert.equal(clipDoc.sourceType, 'paste');
    assert.equal(clipDoc.title, 'Copied Spec');
    assert.equal(clipDoc.blocks.some((b) => b.kind === 'li'), true);
    assert.equal(clipDoc.chunks.some((c) => c.text.includes('Navbar ignored')), false);

    // 2. Plain/Markdown clipboard fallback when HTML is absent
    clipboardPayload = { text: '## Clipboard Markdown\n\nPure plain markdown paragraph.' };
    const plainClipDoc = await host1.readClipboard({ autoPlay: false });
    assert.ok(plainClipDoc);
    assert.equal(plainClipDoc.blocks[0].kind, 'h2');

    // 3. Active browser capture with selectionText
    const selCapDoc = await host1.captureActiveBrowser({ autoPlay: false });
    assert.ok(selCapDoc);
    assert.equal(selCapDoc.sourceType, 'selection');
    assert.equal(selCapDoc.blocks[0].kind, 'h1');
    assert.ok(selCapDoc.chunks.some((c) => c.text.includes('Highlighted selection from authenticated tab.')));

    // 4. Active browser capture error -1743 -> ACTIVE_TAB_REQUIRED automation guidance
    capturePayload = {
      browser: 'Google Chrome',
      url: '',
      title: '',
      error: 'Execution error: Not authorized to send Apple events to Google Chrome. (-1743)',
    };
    const deniedCap = await host1.captureActiveBrowser({ autoPlay: false });
    assert.equal(deniedCap, null);
    assert.equal(host1.getSnapshot().extractionError?.code, 'ACTIVE_TAB_REQUIRED');
    assert.match(host1.getSnapshot().extractionError?.message ?? '', /Automation/);

    // 5. Settings persistence roundtrip through DesktopBridge -> createDesktopStorageArea -> createSettingsStore
    await host1.updateSettings({
      playbackSpeed: 1.5,
      theme: 'dark',
      perParagraphLanguageDetection: true,
      autoScroll: false,
      voicePreferences: { 'es-ES': 'com.apple.voice.compact.es-ES.Monica' },
    });

    const harness2 = createMockNativeBridgeHarness({
      initialStorage: harness1.storageData,
    });
    const host2 = createDesktopHost({
      bridge: harness2.bridge,
      parseHtml: (html, url) => new JSDOM(html, { url }).window.document,
    });
    await host2.init();
    const reloaded = host2.getSettings();
    assert.equal(reloaded.playbackSpeed, 1.5);
    assert.equal(reloaded.theme, 'dark');
    assert.equal(reloaded.autoScroll, false);
    assert.deepEqual(reloaded.voicePreferences, {
      'es-ES': 'com.apple.voice.compact.es-ES.Monica',
    });

    // Also verify browser fallback bridge storage roundtrip via localStorage/memory
    const fallbackBridge = createDesktopBridge({ windowObj: {} });
    assert.equal(fallbackBridge.mode, 'browser-fallback');
    const store = createSettingsStore(createDesktopStorageArea(fallbackBridge));
    await store.set({ ...DEFAULT_SETTINGS, playbackSpeed: 1.75, theme: 'light' });
    const roundtripped = await store.get();
    assert.equal(roundtripped.playbackSpeed, 1.75);
    assert.equal(roundtripped.theme, 'light');
  });

  it('wires NativeMacSpeechDriver + SpeechEngine with prosody, rate/pitch, voice mapping, pause/resume/stop, and fallback', async () => {
    const harness = createMockNativeBridgeHarness({ autoEndSpeech: false });
    const host = createDesktopHost({
      bridge: harness.bridge,
      parseHtml: (html, url) => new JSDOM(html, { url }).window.document,
      sleep: async () => true,
    });
    await host.init();

    const md = [
      '# Architecture Overview',
      '',
      'Our desktop reader architecture initializes English audio quickly and cleanly for all listeners across every document section while preserving clear headings, natural pauses, and consistent structure.',
      '',
      'Esta sección describe cómo el sistema procesa párrafos completos en español con gran claridad y pausas naturales para el oyente.',
    ].join('\n');

    const doc = await host.loadPlainOrMarkdownText(md, { autoPlay: false });
    assert.ok(doc);

    await host.setSpeed(1.25);
    await host.play(0);

    // Wait for first speak RPC
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(harness.speakCalls.length, 1);
    const firstCall = harness.speakCalls[0];
    // Dotless heading gets terminal '.' for natural macOS AVSpeech pause; rate = 1.25 * 0.92 = 1.15; pitch = 1.0 + 1.0 * 0.05 = 1.05
    assert.equal(firstCall.text, 'Architecture Overview.');
    assert.equal(firstCall.rate, 1.15);
    assert.equal(firstCall.pitch, 1.05);
    assert.equal(firstCall.voiceId, 'com.apple.voice.compact.en-US.Samantha');

    // Finish chunk 0 and chunk 1 -> chunk 2 is Spanish paragraph
    harness.emitEvent({ type: 'speech:end', utteranceId: firstCall.utteranceId });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(harness.speakCalls.length, 2);
    const secondCall = harness.speakCalls[1];
    assert.equal(secondCall.voiceId, 'com.apple.voice.compact.en-US.Samantha');
    assert.equal(secondCall.rate, 1.25);

    harness.emitEvent({ type: 'speech:end', utteranceId: secondCall.utteranceId });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(harness.speakCalls.length, 3);
    const thirdCall = harness.speakCalls[2];
    assert.equal(thirdCall.lang, 'es-ES');
    assert.equal(thirdCall.voiceId, 'com.apple.voice.compact.es-ES.Monica');

    // Pause -> invokes stopSpeech() and moves status to 'paused'; resume -> replays active chunk
    const stopsBeforePause = harness.stopCalls;
    host.pause();
    assert.equal(host.engine.getState().status, 'paused');
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(harness.stopCalls > stopsBeforePause);

    await host.resume();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(harness.speakCalls.length, 4);
    assert.equal(harness.speakCalls[3].voiceId, 'com.apple.voice.compact.es-ES.Monica');

    host.stop();
    assert.equal(host.engine.getState().status, 'stopped');

    // Verify NATIVE_SPEECH_UNAVAILABLE degrades cleanly to fallbackDriver
    const fallbackSpoken: string[] = [];
    const fallbackBridge = createBrowserFallbackBridge({ windowObj: {} });
    const fallbackDriver: WebSpeechDriverLike = {
      async listVoices() {
        return [];
      },
      async speak(chunk) {
        fallbackSpoken.push(chunk.text);
        return { completed: true, aborted: false, paused: false };
      },
      pause() {},
      stop() {},
    };
    const nativeFallbackDriver = new NativeMacSpeechDriver({
      bridge: fallbackBridge,
      fallbackDriver,
    });
    const fallbackEngine = new SpeechEngine({
      webSpeechDriver: nativeFallbackDriver,
      sleep: async () => true,
    });
    fallbackEngine.loadDocument(doc, DEFAULT_SETTINGS, { autoPlay: true });
    await fallbackEngine.waitForIdle();
    assert.equal(fallbackEngine.getState().status, 'completed');
    assert.equal(fallbackSpoken.length, doc.chunks.length);
  });
});

describe('Desktop Controller, DOM UI, Themes, Outline & Shortcuts (desktop.ts + desktop.html + ui-state.ts)', () => {
  it('reduces system/light/dark themes and outline state via ui-state.ts', () => {
    const initial = createInitialUiState({ systemPrefersDark: true });
    assert.equal(initial.effectiveTheme, 'dark');

    const toLight = reduceUiState(initial, {
      type: 'SETTINGS_UPDATED',
      settings: { ...DEFAULT_SETTINGS, theme: 'light' },
    });
    assert.equal(toLight.effectiveTheme, 'light');

    const backToSystem = reduceUiState(toLight, {
      type: 'SETTINGS_UPDATED',
      settings: { ...DEFAULT_SETTINGS, theme: 'system' },
    });
    assert.equal(backToSystem.effectiveTheme, 'dark');

    const systemSwitched = reduceUiState(backToSystem, {
      type: 'SYSTEM_THEME_CHANGED',
      systemPrefersDark: false,
    });
    assert.equal(systemSwitched.effectiveTheme, 'light');
  });

  it('drives desktop.html DOM: Markdown paste, theme toggle, outline navigation, shortcuts, and file:open bridge event', async () => {
    const html = fs.readFileSync(
      path.join(ROOT_DIR, 'src', 'desktop', 'desktop.html'),
      'utf8',
    );
    const dom = new JSDOM(html, { url: 'file:///Applications/Chrome%20Reader.app/Contents/Resources/app/desktop.html' });
    const { window: domWin } = dom;
    const { document: domDoc } = domWin;

    // Polyfill matchMedia and scrollIntoView cleanly for JSDOM
    let prefersDark = false;
    const mediaListeners = new Set<(ev: { matches: boolean }) => void>();
    (domWin as unknown as { matchMedia: unknown }).matchMedia = () => ({
      get matches() {
        return prefersDark;
      },
      media: '(prefers-color-scheme: dark)',
      addEventListener: (_type: string, fn: (ev: { matches: boolean }) => void) => {
        mediaListeners.add(fn);
      },
      removeEventListener: (_type: string, fn: (ev: { matches: boolean }) => void) => {
        mediaListeners.delete(fn);
      },
    });
    (domWin.HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView = () => {};

    const harness = createMockNativeBridgeHarness({ autoEndSpeech: false });
    const host = createDesktopHost({
      bridge: harness.bridge,
      parseHtml: (rawHtml, url) => new JSDOM(rawHtml, { url }).window.document,
      sleep: async () => true,
    });

    const controller = createDesktopAppController({
      host,
      doc: domDoc,
      win: domWin as unknown as Window,
    });
    await controller.init();

    // 1. Default system light -> toggle theme button -> dark -> persisted
    assert.equal(domDoc.documentElement.dataset.theme, 'light');
    domDoc.getElementById('btn-toggle-theme')!.click();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(domDoc.documentElement.dataset.theme, 'dark');
    assert.equal(host.getSettings().theme, 'dark');

    // Switch settings theme to 'system' and trigger prefers-color-scheme change
    const settingTheme = domDoc.getElementById('setting-theme') as HTMLSelectElement;
    settingTheme.value = 'system';
    settingTheme.dispatchEvent(new domWin.Event('change', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(domDoc.documentElement.dataset.theme, 'light');
    prefersDark = true;
    for (const fn of mediaListeners) {
      fn({ matches: true });
    }
    assert.equal(domDoc.documentElement.dataset.theme, 'dark');

    // 2. Paste Markdown in UI panel & load
    domDoc.getElementById('btn-toggle-paste')!.click();
    assert.equal(domDoc.getElementById('paste-panel')!.hidden, false);

    const pasteInput = domDoc.getElementById('paste-textarea') as HTMLTextAreaElement;
    pasteInput.value = [
      '# Section One',
      '',
      'First body paragraph introduces desktop reading.',
      '',
      '## Section Two',
      '',
      'Second body paragraph tests outline navigation.',
    ].join('\n');

    // Typing 'o' or 't' inside pasteTextarea MUST NOT trigger shortcuts
    pasteInput.dispatchEvent(new domWin.KeyboardEvent('keydown', { key: 't', bubbles: true }));
    assert.equal(domDoc.documentElement.dataset.theme, 'dark');

    domDoc.getElementById('btn-read-pasted')!.click();
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(domDoc.getElementById('paste-panel')!.hidden, true);
    assert.equal(domDoc.getElementById('document-container')!.hidden, false);
    assert.equal(domDoc.getElementById('doc-title')!.textContent, 'Section One');

    // 3. Toggle Outline with 'o' keyboard shortcut and jump to Section Two
    domDoc.dispatchEvent(new domWin.KeyboardEvent('keydown', { key: 'o', bubbles: true }));
    assert.equal(domDoc.getElementById('outline-drawer')!.hidden, false);

    const outlineBtns = Array.from(
      domDoc.querySelectorAll<HTMLButtonElement>('#outline-list .cr-outline-item'),
    );
    assert.equal(outlineBtns.length, 2);
    assert.equal(outlineBtns[1].textContent, 'Section Two');

    outlineBtns[1].click();
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(host.engine.getState().currentBlockId, outlineBtns[1].dataset.blockId);

    // 4. Speed shortcut '+' increases speed and updates #speed-label
    domDoc.dispatchEvent(new domWin.KeyboardEvent('keydown', { key: '+', bubbles: true }));
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(domDoc.getElementById('speed-label')!.textContent, '1.10x');

    // 5. Escape closes outline drawer first, then second Escape stops playback
    domDoc.dispatchEvent(new domWin.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    assert.equal(domDoc.getElementById('outline-drawer')!.hidden, true);
    domDoc.dispatchEvent(new domWin.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    assert.equal(host.engine.getState().status, 'stopped');

    // 6. Native file:open bridge event loads Markdown file directly
    const mdText = '# Opened Note\n\nOpened via macOS Finder Open With handler.';
    harness.emitEvent({
      type: 'file:open',
      file: {
        name: 'opened.md',
        path: '/Users/demo/opened.md',
        mimeType: 'text/markdown',
        byteLength: Buffer.byteLength(mdText),
        isBase64: false,
        data: mdText,
      },
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(domDoc.getElementById('doc-title')!.textContent, 'opened');
    assert.equal(domDoc.querySelector('#reader-blocks h1')?.textContent, 'Opened Note');

    // 7. Language override dropdown changes document language
    const langSelect = domDoc.getElementById('doc-lang-select') as HTMLSelectElement;
    langSelect.value = 'fr-FR';
    langSelect.dispatchEvent(new domWin.Event('change', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(domDoc.getElementById('badge-langs')!.textContent, 'fr-FR');

    controller.dispose();
  });
});

describe('macOS JXA Host & Pure Helpers Syntax and Logic (app.jxa, jxa-helpers.js, ChromeReader.sh)', () => {
  it('passes syntax checks on app.jxa, jxa-helpers.js, and ChromeReader.sh with zero ObjC-block/Python/chrome.tts violations', () => {
    const appJxaPath = path.join(ROOT_DIR, 'src', 'desktop', 'macos', 'app.jxa');
    const helpersPath = path.join(ROOT_DIR, 'src', 'desktop', 'macos', 'jxa-helpers.js');
    const launcherPath = path.join(ROOT_DIR, 'src', 'desktop', 'macos', 'ChromeReader.sh');

    const jxaSource = fs.readFileSync(appJxaPath, 'utf8');
    execFileSync(process.execPath, ['--input-type=commonjs', '--check'], {
      input: jxaSource,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    assert.doesNotThrow(() => new vm.Script(jxaSource, { filename: appJxaPath }));

    // Ensure JXA avoids fragile ObjC block/struct bindings & forbidden chrome.tts
    assert.equal(/\bObjC\.bindFunction\b/.test(jxaSource), false);
    assert.equal(/\bchrome\.tts\b/.test(jxaSource), false);

    execFileSync(process.execPath, ['--check', helpersPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    execFileSync('sh', ['-n', launcherPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const shSource = fs.readFileSync(launcherPath, 'utf8');
    assert.equal(/\bpython3\b/.test(shSource), false);
  });

  it('validates jxa-helpers.js URL checks, curl header parsing, AVSpeech mapping, storage helpers, and browser capture parsing', () => {
    const helpers = require(path.join(
      ROOT_DIR,
      'src',
      'desktop',
      'macos',
      'jxa-helpers.js',
    )) as {
      BROWSER_CAPTURE_DELIMITER: string;
      validateHttpUrl: (u: string) => { ok: boolean; url?: string; error?: string };
      parseCurlHeaders: (raw: string) => { status: number; contentType: string };
      parseCurlWriteOut: (raw: string, fallback: string) => { status: number; url: string; contentType: string };
      isBinaryContentType: (ct: string, url: string) => boolean;
      mapRateToAVSpeech: (r: number, min: number, def: number, max: number) => number;
      mapPitchToAVSpeech: (p: number) => number;
      isSupportedDocumentPath: (p: string) => boolean;
      isBinaryDocumentPath: (p: string) => boolean;
      inferMimeType: (p: string) => string;
      mergeStorageRecords: (a: Record<string, unknown>, b: Record<string, unknown>) => Record<string, unknown>;
      pickStorageRecords: (s: Record<string, unknown>, keys?: string | string[] | null) => Record<string, unknown>;
      parseBrowserCaptureOutput: (raw: string, browser: string) => DesktopBrowserCapture;
      parseBridgeRequestBody: (raw: string) => unknown;
      buildEvaluateBridgeReceiveScript: (env: unknown) => string;
      buildEvaluateBridgeEventScript: (ev: unknown) => string;
    };

    assert.equal(helpers.validateHttpUrl('https://example.com/post').ok, true);
    assert.equal(helpers.validateHttpUrl('file:///etc/passwd').ok, false);
    assert.equal(helpers.validateHttpUrl('https://example.com\nEvil').ok, false);
    assert.equal(helpers.validateHttpUrl('   ').ok, false);

    // Multi-hop redirect curl headers -> picks final HTTP block
    const parsedHdrs = helpers.parseCurlHeaders(
      'HTTP/1.1 302 Found\r\nLocation: https://example.com/final\r\n\r\nHTTP/2 200\r\nContent-Type: application/pdf\r\n\r\n',
    );
    assert.equal(parsedHdrs.status, 200);
    assert.equal(parsedHdrs.contentType, 'application/pdf');

    const writeOut = helpers.parseCurlWriteOut(
      '__CR_CURL_META__\t200\thttps://example.com/doc.pdf\tapplication/pdf\n',
      'https://example.com/',
    );
    assert.deepEqual(writeOut, {
      status: 200,
      url: 'https://example.com/doc.pdf',
      contentType: 'application/pdf',
    });

    assert.equal(helpers.isBinaryContentType('application/pdf', 'https://example.com/a'), true);
    assert.equal(helpers.isBinaryContentType('text/html', 'https://example.com/a.pdf?dl=1'), true);
    assert.equal(helpers.isBinaryContentType('text/html; charset=utf-8', 'https://example.com/post'), false);

    // AVSpeech rate & pitch clamping
    assert.equal(helpers.mapRateToAVSpeech(1.0, 0.0, 0.5, 1.0), 0.5);
    assert.ok(helpers.mapRateToAVSpeech(2.0, 0.0, 0.5, 1.0) > 0.5);
    assert.ok(helpers.mapRateToAVSpeech(0.75, 0.0, 0.5, 1.0) < 0.5);
    assert.equal(helpers.mapRateToAVSpeech(99, 0.0, 0.5, 1.0) <= 1.0, true);
    assert.equal(helpers.mapPitchToAVSpeech(0.2), 0.5);
    assert.equal(helpers.mapPitchToAVSpeech(5.0), 2.0);
    assert.equal(helpers.mapPitchToAVSpeech(1.125), 1.125);

    assert.equal(helpers.isSupportedDocumentPath('/tmp/test.markdown'), true);
    assert.equal(helpers.isSupportedDocumentPath('/tmp/test.exe'), false);
    assert.equal(helpers.isBinaryDocumentPath('/tmp/doc.PDF'), true);
    assert.equal(helpers.inferMimeType('/tmp/notes.md'), 'text/markdown');

    const merged = helpers.mergeStorageRecords({ a: 1, b: 2 }, { b: 3, c: 4 });
    assert.deepEqual(merged, { a: 1, b: 3, c: 4 });
    assert.deepEqual(helpers.pickStorageRecords(merged, ['a', 'c']), { a: 1, c: 4 });

    const sep = helpers.BROWSER_CAPTURE_DELIMITER;
    const cap = helpers.parseBrowserCaptureOutput(
      `https://docs.google.com/document/d/1/edit${sep}My Doc${sep}Selected phrase${sep}<html></html>`,
      'Google Chrome',
    );
    assert.deepEqual(cap, {
      browser: 'Google Chrome',
      url: 'https://docs.google.com/document/d/1/edit',
      title: 'My Doc',
      selectionText: 'Selected phrase',
      html: '<html></html>',
    });

    const emptyCap = helpers.parseBrowserCaptureOutput('', 'Safari');
    assert.ok(emptyCap.error);

    assert.deepEqual(helpers.parseBridgeRequestBody('{"id":"1"}'), { id: '1' });
    assert.match(helpers.buildEvaluateBridgeReceiveScript({ id: '1', ok: true }), /__crBridgeReceive/);
    assert.match(helpers.buildEvaluateBridgeEventScript({ type: 'menu:action' }), /__crBridgeEvent/);
  });
});
