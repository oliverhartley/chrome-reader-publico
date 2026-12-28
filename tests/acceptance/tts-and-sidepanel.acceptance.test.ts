import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';

registerHooks({
  resolve(specifier, ctx, next) {
    if (specifier.endsWith('/vendor/pdfjs/pdf.min.mjs')) {
      return {
        shortCircuit: true,
        url: pathToFileURL(
          path.resolve('node_modules/pdfjs-dist/legacy/build/pdf.mjs'),
        ).href,
      };
    }
    return next(specifier, ctx);
  },
});

import {
  createServiceWorkerController,
  MENU_ID_OPEN_PANEL,
  MENU_ID_READ_PAGE,
  MENU_ID_READ_SELECTION,
} from '../../src/background/service-worker.js';
import { buildDocumentModel } from '../../src/parsing/prosody-builder.js';
import {
  DEFAULT_SETTINGS,
  SETTINGS_STORAGE_KEY,
} from '../../src/shared/constants.js';
import { createSettingsStore, type StorageArea } from '../../src/shared/storage.js';
import type {
  DocumentModel,
  ExtensionSettings,
  PlaybackState,
  RawBlock,
  RuntimeMessage,
} from '../../src/shared/types.js';
import {
  buildOutlineViewItems,
  createInitialUiState,
  formatErrorCard,
  formatTimeMs,
  mapShortcutAction,
  reduceUiState,
} from '../../src/sidepanel/ui-state.js';
import { SpeechEngine } from '../../src/tts/speech-engine.js';
import {
  WebSpeechDriver,
  type SpeechSynthesisLike,
  type SpeechSynthesisUtteranceLike,
} from '../../src/tts/web-speech-driver.js';

function createMemoryStorageArea(): {
  area: StorageArea;
  data: Record<string, unknown>;
} {
  const data: Record<string, unknown> = {};
  const area: StorageArea = {
    async get(keys) {
      if (keys == null) {
        return { ...data };
      }
      if (typeof keys === 'string') {
        return keys in data ? { [keys]: data[keys] } : {};
      }
      if (Array.isArray(keys)) {
        const out: Record<string, unknown> = {};
        for (const k of keys) {
          if (k in data) out[k] = data[k];
        }
        return out;
      }
      const out: Record<string, unknown> = {};
      for (const [k, defVal] of Object.entries(keys)) {
        out[k] = k in data ? data[k] : defVal;
      }
      return out;
    },
    async set(items) {
      Object.assign(data, items);
    },
  };
  return { area, data };
}

function makeTestDocument(docId = 'doc-accept-1'): DocumentModel {
  const blocks: RawBlock[] = [
    { kind: 'h1', headingLevel: 1, text: 'Executive Summary' },
    {
      kind: 'p',
      text: 'First sentence introduces the engine. Second sentence checks skipping.',
    },
    { kind: 'h2', headingLevel: 2, text: 'Technical Architecture' },
    {
      kind: 'p',
      text: 'Third sentence covers lookahead buffering. Fourth sentence completes the flow.',
    },
  ];
  return buildDocumentModel({
    docId,
    title: 'Executive Summary',
    url: 'https://example.org/spec',
    sourceType: 'article',
    blocks,
    primaryLanguage: {
      language: 'en-US',
      baseLanguage: 'en',
      source: 'html-lang',
      confidence: 100,
      isReliable: true,
    },
  });
}

function makeMockSpeechDriver(opts: {
  voices?: Array<{ voiceURI: string; name: string; lang: string; localService?: boolean }>;
  autoEnd?: boolean;
} = {}) {
  const spokenUtterances: SpeechSynthesisUtteranceLike[] = [];
  const cancelCalls: number[] = [];
  let activeUtterance: SpeechSynthesisUtteranceLike | null = null;
  const voices = opts.voices ?? [
    { voiceURI: 'ws-en-US', name: 'Mock US English', lang: 'en-US', localService: true },
  ];

  const synth: SpeechSynthesisLike = {
    speaking: false,
    pending: false,
    getVoices() {
      return voices;
    },
    speak(utt) {
      activeUtterance = utt;
      synth.speaking = true;
      spokenUtterances.push(utt);
      if (opts.autoEnd !== false) {
        queueMicrotask(() => {
          if (activeUtterance === utt) {
            synth.speaking = false;
            activeUtterance = null;
            utt.onend?.();
          }
        });
      }
    },
    cancel() {
      cancelCalls.push(Date.now());
      synth.speaking = false;
      const cur = activeUtterance;
      activeUtterance = null;
      cur?.onerror?.({ error: 'canceled' });
    },
  };

  const driver = new WebSpeechDriver({
    speechSynthesis: synth,
    createUtterance: (text) => ({
      text,
      lang: 'en-US',
      voice: null,
      rate: 1,
      pitch: 1,
      onend: null,
      onerror: null,
    }),
    voicesWaitTimeoutMs: 20,
    watchdogMs: 5000,
  });

  return {
    driver,
    synth,
    spokenUtterances,
    cancelCalls,
    finishCurrent() {
      const cur = activeUtterance;
      if (cur) {
        synth.speaking = false;
        activeUtterance = null;
        cur.onend?.();
      }
    },
  };
}

describe('Acceptance: Web Speech Engine, Offscreen, Service Worker & Side Panel', () => {
  it('speaks structured chunks via Web Speech API and never accesses chrome.tts', async () => {
    const g = globalThis as { chrome?: Record<string, unknown> };
    const prevChrome = g.chrome;
    let chromeTtsTouched = false;
    g.chrome = {
      get tts() {
        chromeTtsTouched = true;
        throw new Error('chrome.tts MUST NEVER be accessed');
      },
    };

    try {
      const doc = makeTestDocument('doc-web-speech');
      const speechMock = makeMockSpeechDriver();
      const sleepMs: number[] = [];

      const engine = new SpeechEngine({
        webSpeechDriver: speechMock.driver,
        sleep: async (ms) => {
          sleepMs.push(ms);
          return true;
        },
      });

      const settings: ExtensionSettings = {
        ...DEFAULT_SETTINGS,
        playbackSpeed: 1.1,
      };

      engine.loadDocument(doc, settings, { autoPlay: true });
      await engine.waitForIdle();

      const finalState = engine.getState();
      assert.equal(finalState.status, 'completed');
      assert.equal(finalState.activeEngine, 'web-speech');
      assert.equal(finalState.speed, 1.1);
      assert.equal(finalState.progressPercent, 100);
      assert.equal(finalState.remainingMs, 0);
      assert.equal(speechMock.spokenUtterances.length, doc.chunks.length);
      // H1 chunk has rateMultiplier 0.92 * 1.1 = 1.012
      assert.equal(speechMock.spokenUtterances[0].rate, 1.012);
      assert.ok(sleepMs.length > 0);
      assert.equal(chromeTtsTouched, false);
    } finally {
      if (prevChrome === undefined) {
        delete g.chrome;
      } else {
        g.chrome = prevChrome;
      }
    }
  });

  it('supports transport controls and 0.75x-2.5x speed scaling in SpeechEngine', async () => {
    const doc = makeTestDocument('doc-transport');
    const speech = makeMockSpeechDriver({ autoEnd: false });

    const engine = new SpeechEngine({
      webSpeechDriver: speech.driver,
      sleep: async () => true,
    });

    engine.loadDocument(doc, {
      ...DEFAULT_SETTINGS,
      playbackSpeed: 1.0,
    });

    await engine.play(0);
    await new Promise((r) => setTimeout(r, 25));

    assert.equal(engine.getState().status, 'playing');
    assert.equal(engine.getState().currentChunkIndex, 0);

    // Speed bounds & live updates (0.75x..2.5x, including 1.1x)
    const speed11 = engine.setSpeed(1.1);
    assert.equal(speed11.speed, 1.1);
    assert.equal(engine.setSpeed(5.0).speed, 2.5);
    assert.equal(engine.setSpeed(0.2).speed, 0.75);
    engine.setSpeed(2.0);
    const remainingAt2x = engine.getState().remainingMs;
    engine.setSpeed(1.0);
    const remainingAt1x = engine.getState().remainingMs;
    assert.ok(remainingAt2x < remainingAt1x);

    // Pause -> Resume keeps exact chunk index
    engine.pause();
    assert.equal(engine.getState().status, 'paused');
    assert.equal(engine.getState().currentChunkIndex, 0);
    await engine.resume();
    assert.equal(engine.getState().status, 'playing');

    // Next sentence -> Next paragraph -> Prev paragraph -> Prev sentence
    await engine.nextSentence();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(engine.getState().currentChunkIndex, 1);

    await engine.nextParagraph();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(engine.getState().currentChunkIndex, 3); // 'h2' Technical Architecture

    await engine.prevParagraph();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(engine.getState().currentChunkIndex, 1); // 'p' block 1

    await engine.prevSentence();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(engine.getState().currentChunkIndex, 0);

    // Stop resets cleanly to chunk 0
    engine.stop();
    assert.equal(engine.getState().status, 'stopped');
    assert.equal(engine.getState().currentChunkIndex, 0);
  });

  it('orchestrates service worker, PDF offscreen parsing, policy errors, and offscreen restart rehydration', async () => {
    const { area: localStorageArea } = createMemoryStorageArea();
    const { area: sessionStorageArea } = createMemoryStorageArea();
    const settingsStore = createSettingsStore(localStorageArea);

    const speech = makeMockSpeechDriver({ autoEnd: false });
    const offscreenEngine = new SpeechEngine({
      webSpeechDriver: speech.driver,
      sleep: async () => true,
    });

    const broadcasts: RuntimeMessage[] = [];
    let offscreenExists = false;
    let createOffscreenCalls = 0;

    const { createOffscreenMessageHandler } = await import(
      '../../src/offscreen/offscreen.js'
    );
    let currentOffscreen = createOffscreenMessageHandler({
      engine: offscreenEngine,
      pdfDeps: { getDocument: (opts) => pdfjsLib.getDocument(opts) },
      onPlaybackState: (st) => {
        void sw.handleBroadcastEvent({
          target: 'broadcast',
          type: 'EVT_PLAYBACK_STATE',
          playback: st,
        });
      },
    });

    const callOrder: string[] = [];
    const createdMenus: Array<{ id: string; title: string; contexts: string[] }> = [];
    let activeTab: { id: number; windowId: number; url?: string; title?: string } = {
      id: 101,
      windowId: 7,
      url: 'https://example.org/doc',
      title: 'Example Doc',
    };
    let lastQueryInfo: { active?: boolean; lastFocusedWindow?: boolean } | null = null;
    let scriptMode: 'ok' | 'corp-policy' | 'active-tab-missing' = 'ok';
    let fileSchemeAllowed = false;

    const sw = createServiceWorkerController({
      settingsStore,
      sessionStorage: sessionStorageArea,
      tabs: {
        async query(q) {
          lastQueryInfo = q;
          callOrder.push('tabs.query');
          return [activeTab];
        },
      },
      sidePanel: {
        async open(opts) {
          callOrder.push(`sidePanel.open:${opts.windowId}`);
        },
      },
      contextMenus: {
        async removeAll() {},
        create(props, cb) {
          createdMenus.push(props);
          cb?.();
        },
      },
      offscreen: {
        async createDocument() {
          createOffscreenCalls += 1;
          offscreenExists = true;
        },
        async hasDocument() {
          return offscreenExists;
        },
      },
      runtime: {
        async getContexts() {
          return offscreenExists ? [{ contextType: 'OFFSCREEN_DOCUMENT' }] : [];
        },
        getURL: (p) => `chrome-extension://mock-id/${p}`,
      },
      extension: {
        async isAllowedFileSchemeAccess() {
          return fileSchemeAllowed;
        },
      },
      scripting: {
        async executeScript<Args extends unknown[], Res>(injection: {
          target: { tabId: number };
          files?: string[];
          func?: (...args: Args) => Res | Promise<Res>;
          args?: Args;
        }): Promise<Array<{ result?: Res }>> {
          if (scriptMode === 'corp-policy') {
            throw new Error(
              'This page cannot be scripted due to an ExtensionsSettings policy.',
            );
          }
          if (scriptMode === 'active-tab-missing') {
            throw new Error(
              'Cannot access contents of the page. Extension manifest must request permission.',
            );
          }
          if (injection.files) {
            return [{ result: undefined }] as Array<{ result?: Res }>;
          }
          return [
            {
              result: {
                kind: 'blocks',
                sourceType: 'article',
                title: 'Sample Article',
                url: activeTab.url ?? 'https://example.org/doc',
                htmlLang: 'en-US',
                blocks: [
                  { kind: 'h1', headingLevel: 1, text: 'Article Heading' },
                  { kind: 'p', text: 'First sentence. Second sentence.' },
                  { kind: 'p', text: 'Second paragraph starts here.' },
                ],
              },
            },
          ] as Array<{ result?: Res }>;
        },
      },
      detectLanguage: async () => ({
        isReliable: true,
        languages: [{ language: 'en', percentage: 99 }],
      }),
      sendOffscreenMessage: (msg) => currentOffscreen.handleMessage(msg),
      broadcastMessage: async (msg) => {
        broadcasts.push(msg);
      },
    });

    // 1. Context menus setup
    await sw.setupContextMenus();
    assert.deepEqual(
      createdMenus.map((m) => m.id),
      [MENU_ID_READ_SELECTION, MENU_ID_READ_PAGE, MENU_ID_OPEN_PANEL],
    );

    // 2. Action click opens Side Panel synchronously BEFORE any async tab query
    const snap = await sw.handleActionClicked(activeTab);
    assert.equal(callOrder[0], 'sidePanel.open:7');
    assert.ok(snap.document && snap.document.chunks.length === 4);

    // Query active tab uses lastFocusedWindow: true
    await sw.handleMessage({ target: 'background', type: 'CMD_EXTRACT_ACTIVE_TAB', mode: 'article' });
    assert.deepEqual(lastQueryInfo, { active: true, lastFocusedWindow: true });

    // Singleton guard: concurrent ensureOffscreenDocument calls create offscreen once
    offscreenExists = false;
    createOffscreenCalls = 0;
    await Promise.all([sw.ensureOffscreenDocument(), sw.ensureOffscreenDocument()]);
    assert.equal(createOffscreenCalls, 1);

    // 3. Error mappings: CORP_POLICY_BLOCKED, ACTIVE_TAB_REQUIRED, FILE_ACCESS_REQUIRED, UNSUPPORTED_URL
    scriptMode = 'corp-policy';
    const corpErrSnap = await sw.extractTab(
      { id: 102, windowId: 7, url: 'https://docs.google.com/document/d/abc/edit' },
      { mode: 'auto' },
    );
    assert.equal(corpErrSnap.extractionError?.code, 'CORP_POLICY_BLOCKED');

    scriptMode = 'active-tab-missing';
    const activeTabErrSnap = await sw.extractTab(
      { id: 103, windowId: 7, url: undefined },
      { mode: 'auto' },
    );
    assert.equal(activeTabErrSnap.extractionError?.code, 'ACTIVE_TAB_REQUIRED');

    scriptMode = 'ok';
    fileSchemeAllowed = false;
    const fileErrSnap = await sw.extractTab(
      { id: 104, windowId: 7, url: 'file:///tmp/demo.pdf' },
      { mode: 'auto' },
    );
    assert.equal(fileErrSnap.extractionError?.code, 'FILE_ACCESS_REQUIRED');

    const unsupportedSnap = await sw.extractTab(
      { id: 105, windowId: 7, url: 'chrome://extensions' },
      { mode: 'auto' },
    );
    assert.equal(unsupportedSnap.extractionError?.code, 'UNSUPPORTED_URL');

    // 4. Context-menu selection fallback on non-scriptable page when selectionText is provided
    scriptMode = 'corp-policy';
    const selCtxSnap = await sw.handleContextMenuClicked(
      { menuItemId: MENU_ID_READ_SELECTION, selectionText: 'Highlighted fallback sentence.' },
      { id: 106, windowId: 7, url: 'https://docs.google.com/document/d/xyz/edit' },
    );
    assert.equal(selCtxSnap.document?.sourceType, 'selection');
    assert.equal(selCtxSnap.document?.chunks[0].text, 'Highlighted fallback sentence.');

    // 5. Real PDF parsing through Offscreen handler
    const pdfDoc = await PDFDocument.create();
    const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
    const page = pdfDoc.addPage([400, 400]);
    page.drawText('Offscreen PDF Acceptance Check', { x: 40, y: 340, size: 14, font });
    const pdfBase64 = Buffer.from(await pdfDoc.save()).toString('base64');
    const pdfRes = await currentOffscreen.handleMessage({
      target: 'offscreen',
      type: 'OFFSCREEN_PARSE_PDF',
      title: 'Check.pdf',
      url: 'https://example.org/check.pdf',
      base64: pdfBase64,
    });
    assert.ok('kind' in pdfRes && pdfRes.kind === 'blocks');
    if ('kind' in pdfRes && pdfRes.kind === 'blocks') {
      assert.match(pdfRes.blocks.map((b) => b.text).join(' '), /Offscreen PDF Acceptance Check/);
    }

    // 6. Offscreen idle-termination restart rehydration test:
    // Load multi-chunk article, skip to chunk 2, pause, then simulate Chrome killing & respawning offscreen!
    scriptMode = 'ok';
    await sw.handleActionClicked(activeTab);
    await sw.handleMessage({ target: 'background', type: 'CMD_NEXT_SENTENCE' });
    await sw.handleMessage({ target: 'background', type: 'CMD_NEXT_SENTENCE' });
    await sw.handleMessage({ target: 'background', type: 'CMD_PAUSE' });

    const beforeRestartSnap = sw.getSnapshot();
    assert.equal(beforeRestartSnap.playback.currentChunkIndex, 2);

    // Simulate Chrome closing idle offscreen document and spawning a fresh empty one
    offscreenExists = false;
    const freshSpeech = makeMockSpeechDriver({ autoEnd: false });
    const freshEngine = new SpeechEngine({
      webSpeechDriver: freshSpeech.driver,
      sleep: async () => true,
    });
    currentOffscreen = createOffscreenMessageHandler({
      engine: freshEngine,
      pdfDeps: { getDocument: (opts) => pdfjsLib.getDocument(opts) },
      onPlaybackState: (st) => {
        void sw.handleBroadcastEvent({
          target: 'broadcast',
          type: 'EVT_PLAYBACK_STATE',
          playback: st,
        });
      },
    });

    // Resume via keyboard command -> SW rehydrates fresh offscreen at chunk 2 and plays cleanly!
    await sw.handleCommand('toggle-play-pause');
    const afterRehydrate = freshEngine.getState();
    assert.equal(afterRehydrate.docId, beforeRestartSnap.document?.docId);
    assert.equal(afterRehydrate.currentChunkIndex, 2);
    assert.equal(afterRehydrate.status, 'playing');
    assert.equal(freshSpeech.spokenUtterances[0]?.text, beforeRestartSnap.document?.chunks[2].text);
  });

  it('verifies Side Panel UI state, shortcuts, error cards, and chrome.storage.local persistence in DOM', async () => {
    // 1. Storage persistence & corrupt recovery strictly via chrome.storage.local
    const { area, data } = createMemoryStorageArea();
    const store = createSettingsStore(area);

    await store.update({
      theme: 'dark',
      playbackSpeed: 1.75,
      voicePreferences: { 'fr-FR': 'fr-FR-Local-B' },
    });

    const loaded = await store.get();
    assert.equal(loaded.theme, 'dark');
    assert.equal(loaded.playbackSpeed, 1.75);
    assert.equal(loaded.voicePreferences['fr-FR'], 'fr-FR-Local-B');
    assert.ok(SETTINGS_STORAGE_KEY in data);

    // Corrupt storage values recover gracefully
    data[SETTINGS_STORAGE_KEY] = {
      playbackSpeed: 99,
      lookaheadCount: 99,
      theme: 'neon',
      engineMode: 'invalid',
    };
    const recovered = await store.get();
    assert.equal(recovered.playbackSpeed, 2.5);
    assert.equal(recovered.theme, 'system');

    // 2. Pure UI state & shortcuts
    const doc = makeTestDocument('doc-ui');
    let ui = createInitialUiState({ systemPrefersDark: false });
    ui = reduceUiState(ui, {
      type: 'SNAPSHOT_RECEIVED',
      document: doc,
      playback: {
        docId: doc.docId,
        status: 'playing',
        activeEngine: 'web-speech',
        currentChunkIndex: 3,
        totalChunks: doc.chunks.length,
        currentBlockId: doc.chunks[3].blockId,
        currentChunkLang: 'en-US',
        currentVoiceId: 'en-US-Local-F',
        speed: 1.5,
        progressPercent: 75,
        elapsedMs: 3000,
        remainingMs: 1000,
        errorMessage: null,
      },
      isExtracting: false,
      extractionError: null,
    });

    const outlineItems = buildOutlineViewItems(ui.document, ui.playback.currentChunkIndex);
    assert.equal(outlineItems.length, 2);
    assert.equal(outlineItems[0].isActive, false);
    assert.equal(outlineItems[1].isActive, true);
    assert.equal(formatTimeMs(65_000), '01:05');

    const corpCard = formatErrorCard('CORP_POLICY_BLOCKED', 'blocked', 'https://docs.google.com/d/1');
    assert.match(corpCard.body, /ExtensionSettings/);
    assert.ok(corpCard.actions.some((a) => a.id === 'paste'));

    assert.equal(mapShortcutAction({ key: ' ', target: { tagName: 'DIV' } }), 'toggle-play-pause');
    assert.equal(mapShortcutAction({ key: ' ', target: { tagName: 'BUTTON' } }), null);
    assert.equal(mapShortcutAction({ key: 'j', target: { tagName: 'INPUT' } }), null);
    assert.equal(mapShortcutAction({ key: ']', target: { tagName: 'DIV' } }), 'next-paragraph');
    assert.equal(mapShortcutAction({ key: 'o', target: { tagName: 'DIV' } }), 'toggle-outline');
    assert.equal(mapShortcutAction({ key: 't', target: { tagName: 'DIV' } }), 'toggle-theme');

    // 3. DOM integration check against real sidepanel.html
    const html = fs.readFileSync(
      path.resolve('src/sidepanel/sidepanel.html'),
      'utf8',
    );
    const dom = new JSDOM(html, { url: 'chrome-extension://mock-id/sidepanel/sidepanel.html' });
    const prevWin = globalThis.window;
    const prevDoc = globalThis.document;
    const prevChrome = (globalThis as { chrome?: unknown }).chrome;

    const sentCommands: RuntimeMessage[] = [];
    const { area: panelStorage } = createMemoryStorageArea();
    await panelStorage.set({
      [SETTINGS_STORAGE_KEY]: { ...DEFAULT_SETTINGS, theme: 'light', playbackSpeed: 1.0 },
    });

    Object.assign(globalThis, {
      window: dom.window,
      document: dom.window.document,
      chrome: {
        runtime: {
          getURL: (p: string) => `chrome-extension://mock-id/${p}`,
          sendMessage: async (msg: RuntimeMessage) => {
            sentCommands.push(msg);
            if (msg.target === 'background' && msg.type === 'CMD_GET_SNAPSHOT') {
              return {
                ok: true,
                snapshot: {
                  document: doc,
                  playback: {
                    docId: doc.docId,
                    status: 'playing',
                    activeEngine: 'web-speech',
                    currentChunkIndex: 1,
                    totalChunks: doc.chunks.length,
                    currentBlockId: doc.chunks[1].blockId,
                    currentChunkLang: 'en-US',
                    currentVoiceId: null,
                    speed: 1.1,
                    progressPercent: 25,
                    elapsedMs: 1000,
                    remainingMs: 3000,
                    errorMessage: null,
                  } satisfies PlaybackState,
                  isExtracting: false,
                  extractionError: null,
                },
              };
            }
            if (msg.target === 'background' && msg.type === 'CMD_UPDATE_SETTINGS') {
              const cur = (await panelStorage.get(SETTINGS_STORAGE_KEY))[
                SETTINGS_STORAGE_KEY
              ] as ExtensionSettings;
              const next = { ...cur, ...msg.settings };
              await panelStorage.set({ [SETTINGS_STORAGE_KEY]: next });
              return { ok: true, settings: next };
            }
            if (msg.target === 'background' && msg.type === 'CMD_LIST_VOICES') {
              return { ok: true, voices: [] };
            }
            return { ok: true };
          },
          onMessage: { addListener() {} },
        },
        storage: {
          local: panelStorage,
          onChanged: { addListener() {} },
        },
      },
    });

    try {
      // Prevent sidepanel.ts module-level auto-init from registering a duplicate controller
      const appEl = dom.window.document.getElementById('app')!;
      appEl.id = 'app-suspended';
      const { createSidePanelController } = await import('../../src/sidepanel/sidepanel.js');
      appEl.id = 'app';

      const controller = createSidePanelController();
      await controller.init();
      await new Promise((r) => setTimeout(r, 20));

      const d = dom.window.document;
      assert.equal(d.documentElement.dataset.theme, 'light');
      assert.equal(d.getElementById('fallback-banner'), null);
      assert.equal(d.getElementById('setting-cloud-key'), null);
      assert.equal(d.getElementById('setting-gemini-key'), null);
      assert.equal(
        d.getElementById('chunk-counter')?.textContent,
        `Chunk 2 / ${doc.chunks.length}`,
      );
      assert.equal(d.getElementById('speed-label')?.textContent, '1.10x');
      assert.equal(
        d.querySelector('.cr-speed-preset[data-speed="1.1"]')?.classList.contains('is-active'),
        true,
      );
      assert.equal(
        d.querySelector('.cr-chunk.is-active')?.getAttribute('data-chunk-index'),
        '1',
      );

      // Toggle theme via button -> persisted in chrome.storage.local
      d.getElementById('btn-toggle-theme')?.click();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(d.documentElement.dataset.theme, 'dark');
      const storedAfterTheme = (await panelStorage.get(SETTINGS_STORAGE_KEY))[
        SETTINGS_STORAGE_KEY
      ] as ExtensionSettings;
      assert.equal(storedAfterTheme.theme, 'dark');

      // Open outline drawer and click second heading -> dispatches CMD_JUMP_TO_BLOCK
      d.getElementById('btn-toggle-outline')?.click();
      assert.equal(d.getElementById('outline-drawer')?.hasAttribute('hidden'), false);
      const outlineBtns = Array.from(d.querySelectorAll<HTMLElement>('.cr-outline-item'));
      assert.equal(outlineBtns.length, 2);
      outlineBtns[1].click();
      assert.ok(
        sentCommands.some(
          (m) =>
            m.target === 'background' &&
            m.type === 'CMD_JUMP_TO_BLOCK' &&
            m.blockId === doc.outline[1].blockId,
        ),
      );

      // Click second paragraph -> dispatches CMD_JUMP_TO_BLOCK
      const para2 = d.querySelector('[data-block-id="blk_3"]') as HTMLElement | null;
      assert.ok(para2);
      para2.click();
      assert.ok(
        sentCommands.some(
          (m) => m.target === 'background' && m.type === 'CMD_JUMP_TO_BLOCK' && m.blockId === 'blk_3',
        ),
      );

      // Dispatch keyboard shortcuts ('j' prev sentence, ']' next paragraph, '+' speed up)
      d.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'j', bubbles: true }));
      d.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: ']', bubbles: true }));
      d.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: '+', bubbles: true }));
      await new Promise((r) => setTimeout(r, 20));
      assert.ok(sentCommands.some((m) => m.target === 'background' && m.type === 'CMD_PREV_SENTENCE'));
      assert.ok(sentCommands.some((m) => m.target === 'background' && m.type === 'CMD_NEXT_PARAGRAPH'));
      assert.ok(sentCommands.some((m) => m.target === 'background' && m.type === 'CMD_SET_SPEED'));
    } finally {
      await new Promise((r) => setTimeout(r, 30));
      Object.assign(globalThis, {
        window: prevWin,
        document: prevDoc,
      });
      if (prevChrome === undefined) {
        delete (globalThis as { chrome?: unknown }).chrome;
      } else {
        (globalThis as { chrome?: unknown }).chrome = prevChrome;
      }
    }
  });
});
