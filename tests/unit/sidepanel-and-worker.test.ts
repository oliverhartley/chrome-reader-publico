import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

import { buildExtension } from '../../scripts/build.mjs';
import {
  MENU_ID_OPEN_PANEL,
  MENU_ID_READ_PAGE,
  MENU_ID_READ_SELECTION,
  createServiceWorkerController,
  isUnsupportedBrowserUrl,
  mapExecuteScriptError,
  type ServiceWorkerDeps,
  type SessionStorageLike,
  type TabLike,
} from '../../src/background/service-worker.js';
import type {
  OffscreenMessage,
  OffscreenResponse,
} from '../../src/offscreen/offscreen.js';
import { buildDocumentModel } from '../../src/parsing/prosody-builder.js';
import { DEFAULT_SETTINGS } from '../../src/shared/constants.js';
import { createSettingsStore, type StorageArea } from '../../src/shared/storage.js';
import type {
  DocumentModel,
  PlaybackState,
  RuntimeMessage,
  SpeechChunk,
  VoiceInfo,
} from '../../src/shared/types.js';
import {
  buildLanguageDropdownList,
  buildOutlineViewItems,
  clearVoiceOverrideForLanguage,
  createInitialUiState,
  doesVoiceMatchLanguage,
  findActiveOutlineBlockId,
  formatErrorCard,
  formatTimeMs,
  isSelectionScopedErrorMessage,
  mapShortcutAction,
  normalizeCustomLanguageTag,
  reduceUiState,
  resolveDisplayedVoiceOverride,
  resolveEffectiveTheme,
} from '../../src/sidepanel/ui-state.js';
import { SpeechEngine } from '../../src/tts/speech-engine.js';
import type { WebSpeechDriverLike } from '../../src/tts/tts-types.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '../..');

function createMockStorageArea(
  initial: Record<string, unknown> = {},
): StorageArea & SessionStorageLike & { data: Record<string, unknown> } {
  const data: Record<string, unknown> = structuredClone(initial);
  return {
    data,
    async get(keys) {
      if (typeof keys === 'string') {
        return { [keys]: structuredClone(data[keys]) };
      }
      if (Array.isArray(keys)) {
        const out: Record<string, unknown> = {};
        for (const k of keys) {
          out[k] = structuredClone(data[k]);
        }
        return out;
      }
      return structuredClone(data);
    },
    async set(items) {
      for (const [k, v] of Object.entries(items)) {
        data[k] = structuredClone(v);
      }
    },
  };
}

function makeSampleDoc(docId = 'doc_test_1'): DocumentModel {
  return buildDocumentModel({
    docId,
    title: 'Sample Multi-Section Article',
    url: 'https://example.com/article',
    sourceType: 'article',
    primaryLanguage: {
      language: 'en-US',
      baseLanguage: 'en',
      source: 'chrome-i18n',
      confidence: 99,
      isReliable: true,
    },
    blocks: [
      { kind: 'h1', headingLevel: 1, text: 'Introduction' },
      {
        kind: 'p',
        text: 'First sentence of body. Second sentence of body.',
      },
      { kind: 'h2', headingLevel: 2, text: 'Deep Dive' },
      {
        kind: 'p',
        text: 'Third paragraph sentence one. Third paragraph sentence two.',
      },
    ],
  });
}

function createFakeDrivers(): {
  webSpeechDriver: WebSpeechDriverLike;
  spokenChunks: string[];
} {
  const spokenChunks: string[] = [];
  const webSpeechDriver: WebSpeechDriverLike = {
    async listVoices(): Promise<VoiceInfo[]> {
      return [
        {
          id: 'en-US-Local',
          name: 'English Local',
          lang: 'en-US',
          engine: 'web-speech',
          qualityScore: 60,
          supportsSsmlProsody: false,
          supportsSsmlEmphasis: false,
        },
      ];
    },
    async speak(
      chunk: SpeechChunk,
      _voice,
      _lang,
      _speed,
      signal?: AbortSignal,
    ) {
      spokenChunks.push(chunk.text);
      if (signal?.aborted) {
        return { completed: false, aborted: true, paused: false };
      }
      // Stay active briefly until aborted or resolved
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 40);
        signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });
      if (signal?.aborted) {
        return { completed: false, aborted: true, paused: false };
      }
      return { completed: true, aborted: false, paused: false };
    },
    pause() {},
    stop() {},
  };
  return { webSpeechDriver, spokenChunks };
}

function createEngineOffscreenAdapter(): {
  engine: SpeechEngine;
  handleMessage: (msg: OffscreenMessage) => Promise<OffscreenResponse>;
} {
  const { webSpeechDriver } = createFakeDrivers();
  const engine = new SpeechEngine({ webSpeechDriver });

  const handleMessage = async (
    msg: OffscreenMessage,
  ): Promise<OffscreenResponse> => {
    switch (msg.type) {
      case 'OFFSCREEN_LOAD_DOC':
        return {
          ok: true,
          state: engine.loadDocument(msg.document, msg.settings, {
            autoPlay: msg.autoPlay,
            initialChunkIndex: msg.initialChunkIndex,
            initialSpeed: msg.initialSpeed,
          }),
        };
      case 'OFFSCREEN_PLAY':
        await engine.play(msg.fromChunkIndex);
        return { ok: true, state: engine.getState() };
      case 'OFFSCREEN_PAUSE':
        engine.pause();
        return { ok: true, state: engine.getState() };
      case 'OFFSCREEN_RESUME':
        await engine.resume();
        return { ok: true, state: engine.getState() };
      case 'OFFSCREEN_STOP':
        engine.stop();
        return { ok: true, state: engine.getState() };
      case 'OFFSCREEN_SEEK_CHUNK':
        await engine.seekChunk(msg.chunkIndex, msg.autoPlay);
        return { ok: true, state: engine.getState() };
      case 'OFFSCREEN_SET_SPEED':
        return { ok: true, state: engine.setSpeed(msg.speed) };
      case 'OFFSCREEN_UPDATE_SETTINGS':
        return { ok: true, state: engine.updateSettings(msg.settings) };
      case 'OFFSCREEN_GET_STATE':
        return { ok: true, state: engine.getState() };
      case 'OFFSCREEN_LIST_VOICES':
        return { ok: true, voices: await engine.listVoices() };
      default:
        return { ok: false, error: `Unhandled test offscreen message: ${msg.type}` };
    }
  };

  return { engine, handleMessage };
}

describe('Side Panel UI State & Helpers (ui-state.ts)', () => {
  it('resolves effective theme across light, dark, and system settings', () => {
    assert.equal(resolveEffectiveTheme('light', true), 'light');
    assert.equal(resolveEffectiveTheme('dark', false), 'dark');
    assert.equal(resolveEffectiveTheme('system', true), 'dark');
    assert.equal(resolveEffectiveTheme('system', false), 'light');
  });

  it('formats durations cleanly as MM:SS and H:MM:SS', () => {
    assert.equal(formatTimeMs(0), '00:00');
    assert.equal(formatTimeMs(-500), '00:00');
    assert.equal(formatTimeMs(Number.NaN), '00:00');
    assert.equal(formatTimeMs(5_000), '00:05');
    assert.equal(formatTimeMs(65_000), '01:05');
    assert.equal(formatTimeMs(3_600_000), '1:00:00');
    assert.equal(formatTimeMs(3_661_000), '1:01:01');
  });

  it('formats actionable error cards for Corp policy, activeTab, file://, GDocs, and PDF errors', () => {
    const corp = formatErrorCard(
      'CORP_POLICY_BLOCKED',
      'ExtensionsSettings policy blocked',
      'https://docs.google.com/document/d/abc/edit',
    );
    assert.match(corp.title, /Enterprise Policy/i);
    assert.match(corp.body, /ExtensionSettings/i);
    assert.match(corp.body, /Read selected text aloud/);
    assert.equal(corp.actions[0].id, 'paste');

    const activeTab = formatErrorCard('ACTIVE_TAB_REQUIRED', 'Missing activeTab');
    assert.match(activeTab.body, /toolbar icon|Alt\+Shift\+R/i);
    assert.equal(activeTab.actions[0].id, 'retry-auto');

    const fileAccess = formatErrorCard(
      'FILE_ACCESS_REQUIRED',
      'file blocked',
      'file:///tmp/test.pdf',
    );
    assert.match(fileAccess.body, /Allow access to file URLs/i);
    assert.equal(fileAccess.actions[0].id, 'paste');

    const gdocs = formatErrorCard('GDOCS_EXPORT_FORBIDDEN', '');
    assert.match(gdocs.title, /Google Doc Export Restricted/i);
    assert.equal(gdocs.actions[0].id, 'paste');

    const pdfEmpty = formatErrorCard('PDF_EMPTY', '');
    assert.match(pdfEmpty.title, /Scanned or Empty PDF/i);

    const unsupported = formatErrorCard('UNSUPPORTED_URL', '', 'chrome://settings');
    assert.match(unsupported.body, /chrome:\/\//);

    // Selection-aware error cards
    assert.match(corp.body, /Read selected text aloud/);
    assert.match(activeTab.body, /Read page aloud|Read selected text aloud/);

    const selectionActiveTab = formatErrorCard(
      'ACTIVE_TAB_REQUIRED',
      'Chrome requires an explicit gesture on the active tab before reading your selection. Right-click your highlighted text and choose "Read selected text aloud", or click the Chrome Reader toolbar icon or press Alt+Shift+R.',
    );
    assert.equal(selectionActiveTab.title, 'Active Tab Permission Needed');
    assert.equal(selectionActiveTab.actions[0].id, 'retry-auto');
    assert.match(selectionActiveTab.body, /Read selected text aloud/);
    assert.match(selectionActiveTab.body, /Alt\+Shift\+R/);

    const emptyFallback = formatErrorCard('EMPTY_CONTENT', '');
    assert.match(emptyFallback.body, /"Selection"/);
    assert.equal(emptyFallback.body.includes('"Read Selection"'), false);
    assert.deepEqual(emptyFallback.actions, [
      { id: 'paste', label: 'Paste Text Instead', primary: true },
      { id: 'retry-article', label: 'Retry Article' },
    ]);

    assert.equal(
      isSelectionScopedErrorMessage('No readable text is currently selected on this page.'),
      true,
    );
    assert.equal(
      isSelectionScopedErrorMessage('If your selection is inside an embedded frame, right-click the highlighted text and choose "Read selected text aloud".'),
      true,
    );
    assert.equal(
      isSelectionScopedErrorMessage('Opened via Side Panel Selection button.'),
      true,
    );
    assert.equal(
      isSelectionScopedErrorMessage('No readable article text could be extracted from this page.'),
      false,
    );

    const selectionEmptyByMode = formatErrorCard(
      'EMPTY_CONTENT',
      'Custom empty error.',
      'https://skills.google/doc',
      { mode: 'selection' },
    );
    assert.deepEqual(selectionEmptyByMode.actions, [
      { id: 'paste', label: 'Paste Text Instead', primary: true },
      { id: 'retry-selection', label: 'Retry Selection' },
    ]);

    const selectionEmptyByMsg = formatErrorCard(
      'EMPTY_CONTENT',
      'No readable text is currently selected in the main page. If your selection is inside an embedded frame, right-click the highlighted text and choose "Read selected text aloud".',
      'https://skills.google/doc',
    );
    assert.deepEqual(selectionEmptyByMsg.actions, [
      { id: 'paste', label: 'Paste Text Instead', primary: true },
      { id: 'retry-selection', label: 'Retry Selection' },
    ]);

    const genericSelectionEmptyByMsg = formatErrorCard(
      'EMPTY_CONTENT',
      'No readable text is currently selected on this page.',
    );
    assert.deepEqual(genericSelectionEmptyByMsg.actions, [
      { id: 'paste', label: 'Paste Text Instead', primary: true },
      { id: 'retry-selection', label: 'Retry Selection' },
    ]);

    const articleEmptyExplicit = formatErrorCard(
      'EMPTY_CONTENT',
      'No readable article text could be extracted from this page.',
      'https://example.com/empty',
      { mode: 'article' },
    );
    assert.deepEqual(articleEmptyExplicit.actions, [
      { id: 'paste', label: 'Paste Text Instead', primary: true },
      { id: 'retry-article', label: 'Retry Article' },
    ]);

    const activeTabSelectionMode = formatErrorCard(
      'ACTIVE_TAB_REQUIRED',
      'Missing activeTab',
      undefined,
      { mode: 'selection' },
    );
    assert.equal(activeTabSelectionMode.actions[0].id, 'retry-auto');
    assert.equal(activeTabSelectionMode.actions[0].label, 'Try Again');
  });

  it('maps keyboard shortcuts accurately and ignores form inputs and Space on focused buttons/links', () => {
    assert.equal(mapShortcutAction({ key: ' ', code: 'Space' }), 'toggle-play-pause');
    assert.equal(mapShortcutAction({ key: 'ArrowLeft' }), 'prev-sentence');
    assert.equal(mapShortcutAction({ key: 'j' }), 'prev-sentence');
    assert.equal(mapShortcutAction({ key: 'ArrowRight' }), 'next-sentence');
    assert.equal(mapShortcutAction({ key: 'L' }), 'next-sentence');
    assert.equal(
      mapShortcutAction({ key: 'ArrowLeft', shiftKey: true }),
      'prev-paragraph',
    );
    assert.equal(mapShortcutAction({ key: '[' }), 'prev-paragraph');
    assert.equal(
      mapShortcutAction({ key: 'ArrowRight', shiftKey: true }),
      'next-paragraph',
    );
    assert.equal(mapShortcutAction({ key: ']' }), 'next-paragraph');
    assert.equal(mapShortcutAction({ key: 'ArrowUp' }), 'speed-up');
    assert.equal(mapShortcutAction({ key: '+' }), 'speed-up');
    assert.equal(mapShortcutAction({ key: '=' }), 'speed-up');
    assert.equal(mapShortcutAction({ key: 'ArrowDown' }), 'speed-down');
    assert.equal(mapShortcutAction({ key: '-' }), 'speed-down');
    assert.equal(mapShortcutAction({ key: 'o' }), 'toggle-outline');
    assert.equal(mapShortcutAction({ key: 't' }), 'toggle-theme');
    assert.equal(mapShortcutAction({ key: 'Escape' }), 'escape');

    // Modifier chords are ignored
    assert.equal(mapShortcutAction({ key: ' ', ctrlKey: true }), null);
    assert.equal(mapShortcutAction({ key: 'o', metaKey: true }), null);
    assert.equal(mapShortcutAction({ key: 't', altKey: true }), null);

    // Editable controls ignore ALL shortcuts
    for (const tagName of ['INPUT', 'TEXTAREA', 'SELECT']) {
      assert.equal(
        mapShortcutAction({ key: ' ', target: { tagName } }),
        null,
      );
      assert.equal(
        mapShortcutAction({ key: 'ArrowRight', target: { tagName } }),
        null,
      );
    }
    assert.equal(
      mapShortcutAction({
        key: 'o',
        target: { tagName: 'DIV', isContentEditable: true },
      }),
      null,
    );
    assert.equal(
      mapShortcutAction({
        key: 'j',
        target: {
          tagName: 'SPAN',
          closest: (sel: string) => (sel.includes('textarea') ? {} : null),
        },
      }),
      null,
    );

    // Space is ignored on focused buttons, links, [role="button"], or children inside one
    assert.equal(
      mapShortcutAction({ key: ' ', code: 'Space', target: { tagName: 'BUTTON' } }),
      null,
    );
    assert.equal(
      mapShortcutAction({ key: ' ', code: 'Space', target: { tagName: 'A' } }),
      null,
    );
    assert.equal(
      mapShortcutAction({
        key: ' ',
        target: {
          tagName: 'SPAN',
          getAttribute: (attr) => (attr === 'role' ? 'button' : null),
        },
      }),
      null,
    );
    assert.equal(
      mapShortcutAction({
        key: ' ',
        target: {
          tagName: 'SVG',
          closest: (sel: string) => (sel.includes('button') ? {} : null),
        },
      }),
      null,
    );
    // Non-space shortcuts still work when a button is focused
    assert.equal(
      mapShortcutAction({ key: 'o', target: { tagName: 'BUTTON' } }),
      'toggle-outline',
    );
  });

  it('finds active outline heading for chunk indices and builds language dropdown cleanly', () => {
    const doc = makeSampleDoc();
    // doc chunks: 0 = blk_0 (h1), 1..2 = blk_1 (p), 3 = blk_2 (h2), 4..5 = blk_3 (p)
    assert.equal(findActiveOutlineBlockId(doc, 0), 'blk_0');
    assert.equal(findActiveOutlineBlockId(doc, 2), 'blk_0');
    assert.equal(findActiveOutlineBlockId(doc, 3), 'blk_2');
    assert.equal(findActiveOutlineBlockId(doc, 5), 'blk_2');
    assert.equal(findActiveOutlineBlockId(null, 0), null);

    const outlineItems = buildOutlineViewItems(doc, 4);
    assert.equal(outlineItems.length, 2);
    assert.equal(outlineItems[0].isActive, false);
    assert.equal(outlineItems[1].isActive, true);

    const langDoc: DocumentModel = {
      ...doc,
      detectedLanguages: ['fr-FR', 'en-US'],
    };
    const langs = buildLanguageDropdownList(langDoc, {
      sw: 'sw-Voice',
      'fr_fr': 'fr-Voice',
    });
    assert.equal(langs[0], 'en-US');
    assert.ok(langs.includes('fr-FR'));
    assert.ok(langs.includes('sw'));
    assert.equal(
      langs.filter((l) => l.toLowerCase() === 'fr-fr').length,
      1,
    );
    assert.equal(normalizeCustomLanguageTag('bn_in'), 'bn-IN');
  });

  it('reduces UI state transitions cleanly across snapshot, playback, drawers, and theme', () => {
    let state = createInitialUiState({ systemPrefersDark: false });
    assert.equal(state.effectiveTheme, 'light');

    state = reduceUiState(state, {
      type: 'SYSTEM_THEME_CHANGED',
      systemPrefersDark: true,
    });
    assert.equal(state.effectiveTheme, 'dark');

    state = reduceUiState(state, { type: 'TOGGLE_OUTLINE' });
    assert.equal(state.outlineOpen, true);
    assert.equal(state.settingsOpen, false);

    state = reduceUiState(state, { type: 'TOGGLE_SETTINGS' });
    assert.equal(state.settingsOpen, true);
    assert.equal(state.outlineOpen, false);

    state = reduceUiState(state, {
      type: 'SET_USER_SCROLLED_AWAY',
      value: true,
    });
    assert.equal(state.userScrolledAway, true);

    const doc = makeSampleDoc('doc_new');
    state = reduceUiState(state, {
      type: 'SNAPSHOT_RECEIVED',
      document: doc,
      playback: { ...state.playback, docId: doc.docId, totalChunks: 6 },
      isExtracting: false,
      extractionError: null,
    });
    assert.equal(state.document?.docId, 'doc_new');
    assert.equal(state.userScrolledAway, false);

    state = reduceUiState(state, { type: 'OPEN_PASTE_FROM_ERROR' });
    assert.equal(state.pastePanelOpen, true);
    assert.equal(state.extractionError, null);
  });

  it('sidepanel.html conforms to strict CSP and sidepanel.js keeps pdf.min.mjs external', () => {
    const htmlPath = path.join(ROOT_DIR, 'src', 'sidepanel', 'sidepanel.html');
    const html = fs.readFileSync(htmlPath, 'utf8');
    assert.equal(/<script(?![^>]*\bsrc=)/i.test(html), false);
    assert.equal(/\son[a-z]+\s*=/i.test(html), false);
    assert.match(html, /<script\s+type="module"\s+src="sidepanel\.js"><\/script>/i);
    assert.match(html, /id="btn-read-page"/);
    assert.match(html, /id="drop-zone"/);
    assert.equal(/id="setting-cloud-key"/i.test(html), false);
    assert.equal(/id="setting-gemini-key"/i.test(html), false);
    assert.equal(/id="fallback-banner"/i.test(html), false);
    assert.match(html, /id="btn-follow-reading"/);

    const distSidepanelJs = path.join(
      ROOT_DIR,
      'dist',
      'sidepanel',
      'sidepanel.js',
    );
    if (fs.existsSync(distSidepanelJs)) {
      const js = fs.readFileSync(distSidepanelJs, 'utf8');
      assert.match(js, /\.\.\/vendor\/pdfjs\/pdf\.min\.mjs/);
    }
  });
});

describe('Background Service Worker Controller (service-worker.ts)', () => {
  it('registers the 3 context menus cleanly and opens Side Panel synchronously before awaiting extraction', async () => {
    const createdMenus: Array<{ id: string; contexts: string[] }> = [];
    let removeAllCalled = false;
    const callOrder: string[] = [];
    const openedWindows: number[] = [];

    const storage = createMockStorageArea();
    const sessionStorage = createMockStorageArea();
    const doc = makeSampleDoc();
    const offscreen = createEngineOffscreenAdapter();

    const sw = createServiceWorkerController({
      settingsStore: createSettingsStore(storage),
      sessionStorage,
      contextMenus: {
        async removeAll() {
          removeAllCalled = true;
        },
        create(props) {
          createdMenus.push({ id: props.id, contexts: props.contexts });
        },
      },
      sidePanel: {
        async open(opts) {
          callOrder.push('sidePanel.open');
          if (opts.windowId !== undefined) {
            openedWindows.push(opts.windowId);
          }
        },
      },
      tabs: {
        async query(queryInfo) {
          callOrder.push(`tabs.query:${String(queryInfo.lastFocusedWindow)}`);
          return [
            {
              id: 101,
              windowId: 7,
              url: 'https://example.com/article',
              title: 'Example Article',
            },
          ];
        },
      },
      scripting: {
        async executeScript<Args extends unknown[], Res>(inj: {
          target: { tabId: number };
          files?: string[];
          func?: (...args: Args) => Res | Promise<Res>;
          args?: Args;
        }): Promise<Array<{ result?: Res }>> {
          callOrder.push(
            inj.files ? 'executeScript.files' : 'executeScript.func',
          );
          if (inj.files) {
            return [{ result: undefined }];
          }
          return [
            {
              result: {
                kind: 'blocks',
                sourceType: 'article',
                title: doc.title,
                url: doc.url,
                htmlLang: 'en-US',
                blocks: doc.blocks.map((b) => ({ kind: b.kind, text: b.text })),
              } as unknown as Res,
            },
          ];
        },
      },
      offscreen: {
        async createDocument() {},
      },
      runtime: {
        async getContexts() {
          return [{ contextType: 'OFFSCREEN_DOCUMENT' }];
        },
      },
      detectLanguage: async () => ({
        isReliable: true,
        languages: [{ language: 'en', percentage: 99 }],
      }),
      sendOffscreenMessage: (msg) => offscreen.handleMessage(msg),
      broadcastMessage: async () => {},
    });

    await sw.setupContextMenus();
    assert.equal(removeAllCalled, true);
    assert.deepEqual(
      createdMenus.map((m) => m.id),
      [MENU_ID_READ_SELECTION, MENU_ID_READ_PAGE, MENU_ID_OPEN_PANEL],
    );
    assert.deepEqual(createdMenus[0].contexts, ['selection']);
    assert.deepEqual(createdMenus[1].contexts, ['page', 'frame']);
    assert.deepEqual(createdMenus[2].contexts, ['action']);

    // Invoke handleActionClicked WITHOUT awaiting yet -> sidePanel.open must have run synchronously!
    const pendingAction = sw.handleActionClicked({
      id: 101,
      windowId: 7,
      url: 'https://example.com/article',
    });
    assert.deepEqual(openedWindows, [7]);
    assert.equal(callOrder[0], 'sidePanel.open');

    const snapshot = await pendingAction;
    assert.ok(snapshot.document);
    assert.equal(snapshot.document.sourceType, 'article');
    assert.equal(snapshot.extractionError, null);
    assert.equal(snapshot.playback.status, 'playing');
    await sw.handleMessage({ target: 'background', type: 'CMD_STOP' });
  });

  it('handles context menu actions including selection fallback when page/PDF scripting fails', async () => {
    const storage = createMockStorageArea();
    const sessionStorage = createMockStorageArea();
    const offscreen = createEngineOffscreenAdapter();

    let openCalls = 0;
    const executedModes: string[] = [];

    const sw = createServiceWorkerController({
      settingsStore: createSettingsStore(storage),
      sessionStorage,
      sidePanel: {
        async open() {
          openCalls += 1;
        },
      },
      scripting: {
        async executeScript<Args extends unknown[], Res>(inj: {
          target: { tabId: number };
          files?: string[];
          func?: (...args: Args) => Res | Promise<Res>;
          args?: Args;
        }): Promise<Array<{ result?: Res }>> {
          if (inj.target.tabId === 2) {
            throw new Error('Cannot script Chrome PDF embed');
          }
          if (inj.files) {
            return [{ result: undefined }];
          }
          if (inj.args?.[0]) {
            executedModes.push(
              String((inj.args[0] as { mode?: string }).mode ?? ''),
            );
          }
          return [
            {
              result: {
                kind: 'blocks',
                sourceType: 'article',
                title: 'News Page',
                url: 'https://example.com/news',
                blocks: [{ kind: 'p', text: 'Article body from context menu.' }],
              } as unknown as Res,
            },
          ];
        },
      },
      offscreen: { async createDocument() {} },
      runtime: {
        async getContexts() {
          return [{ contextType: 'OFFSCREEN_DOCUMENT' }];
        },
      },
      detectLanguage: async () => ({
        isReliable: true,
        languages: [{ language: 'en', percentage: 98 }],
      }),
      sendOffscreenMessage: (msg) => offscreen.handleMessage(msg),
      broadcastMessage: async () => {},
    });

    // cr-open-panel opens synchronously without disturbing state
    const pOpen = sw.handleContextMenuClicked(
      { menuItemId: MENU_ID_OPEN_PANEL },
      { id: 1, windowId: 9, url: 'https://example.com' },
    );
    assert.equal(openCalls, 1);
    await pOpen;

    // cr-read-selection falls back cleanly to selectionText when scripting fails on PDF/blocked tab
    const pSel = sw.handleContextMenuClicked(
      {
        menuItemId: MENU_ID_READ_SELECTION,
        selectionText: 'Selected PDF paragraph text for read aloud.',
      },
      { id: 2, windowId: 9, url: 'https://example.com/paper.pdf', title: 'Paper PDF' },
    );
    assert.equal(openCalls, 2);
    const snap = await pSel;
    assert.ok(snap.document);
    assert.equal(snap.document.sourceType, 'selection');
    assert.equal(
      snap.document.chunks[0].text,
      'Selected PDF paragraph text for read aloud.',
    );

    // cr-read-page invokes mode: 'article'
    await sw.handleContextMenuClicked(
      { menuItemId: MENU_ID_READ_PAGE },
      { id: 3, windowId: 9, url: 'https://example.com/news' },
    );
    assert.ok(executedModes.includes('article'));
    await sw.handleMessage({ target: 'background', type: 'CMD_STOP' });
  });

  it('uses lastFocusedWindow, maps unsupported URLs, undefined url -> ACTIVE_TAB_REQUIRED, Corp policy, and file:// PDFs', async () => {
    assert.equal(isUnsupportedBrowserUrl('chrome://settings'), true);
    assert.equal(
      isUnsupportedBrowserUrl('chrome-extension://abcdef/sidepanel.html'),
      true,
    );
    assert.equal(isUnsupportedBrowserUrl('devtools://devtools/bundled/app.html'), true);
    assert.equal(isUnsupportedBrowserUrl('edge://settings'), true);
    assert.equal(isUnsupportedBrowserUrl('about:blank'), true);
    assert.equal(
      isUnsupportedBrowserUrl('https://chromewebstore.google.com/detail/xyz'),
      true,
    );
    assert.equal(isUnsupportedBrowserUrl('https://example.com/post'), false);

    assert.equal(
      mapExecuteScriptError(
        new Error('This page cannot be scripted due to an ExtensionsSettings policy.'),
        'https://docs.google.com/document/d/123/edit',
      ).code,
      'CORP_POLICY_BLOCKED',
    );
    assert.equal(
      mapExecuteScriptError(
        new Error('Cannot access contents of the page.'),
        undefined,
      ).code,
      'ACTIVE_TAB_REQUIRED',
    );

    const queriedFlags: Array<boolean | undefined> = [];
    let currentTab: TabLike = { id: 1, windowId: 1, url: 'chrome://extensions' };
    let scriptImpl: NonNullable<ServiceWorkerDeps['scripting']>['executeScript'] =
      async () => {
        throw new Error('Cannot access contents of url');
      };
    let fileAllowed = false;
    const offscreenCalls: OffscreenMessage[] = [];

    const storage = createMockStorageArea();
    const sessionStorage = createMockStorageArea();
    const offscreen = createEngineOffscreenAdapter();

    const sw = createServiceWorkerController({
      settingsStore: createSettingsStore(storage),
      sessionStorage,
      tabs: {
        async query(info) {
          queriedFlags.push(info.lastFocusedWindow);
          return [currentTab];
        },
      },
      scripting: {
        executeScript: (inj) => scriptImpl(inj),
      },
      extension: {
        isAllowedFileSchemeAccess: async () => fileAllowed,
      },
      offscreen: { async createDocument() {} },
      runtime: {
        async getContexts() {
          return [{ contextType: 'OFFSCREEN_DOCUMENT' }];
        },
      },
      detectLanguage: async () => ({
        isReliable: true,
        languages: [{ language: 'en', percentage: 99 }],
      }),
      sendOffscreenMessage: async (msg) => {
        offscreenCalls.push(msg);
        if (msg.type === 'OFFSCREEN_FETCH_PARSE_PDF') {
          return {
            kind: 'blocks',
            sourceType: 'pdf',
            title: msg.title,
            url: msg.url,
            blocks: [{ kind: 'p', text: 'Local file PDF content.' }],
          };
        }
        return offscreen.handleMessage(msg);
      },
      broadcastMessage: async () => {},
    });

    // 1. chrome:// -> UNSUPPORTED_URL
    let res = await sw.handleMessage({
      target: 'background',
      type: 'CMD_EXTRACT_ACTIVE_TAB',
      mode: 'auto',
    });
    assert.equal(queriedFlags[0], true);
    assert.ok(res.ok && 'snapshot' in res);
    assert.equal(res.snapshot.extractionError?.code, 'UNSUPPORTED_URL');

    // 2. tab.url === undefined -> attempts scripting and maps permission error to ACTIVE_TAB_REQUIRED (NOT UNSUPPORTED_URL)
    currentTab = { id: 2, windowId: 1, url: undefined };
    let scriptAttempted = false;
    scriptImpl = async () => {
      scriptAttempted = true;
      throw new Error('Cannot access contents of the page. Extension manifest must request permission.');
    };
    res = await sw.handleMessage({
      target: 'background',
      type: 'CMD_EXTRACT_ACTIVE_TAB',
      mode: 'auto',
    });
    assert.equal(scriptAttempted, true);
    assert.ok(res.ok && 'snapshot' in res);
    assert.equal(res.snapshot.extractionError?.code, 'ACTIVE_TAB_REQUIRED');

    // 3. *.google.com blocked by ExtensionsSettings policy -> CORP_POLICY_BLOCKED
    currentTab = {
      id: 3,
      windowId: 1,
      url: 'https://docs.google.com/document/d/abc/edit',
    };
    scriptImpl = async () => {
      throw new Error('This page cannot be scripted due to an ExtensionsSettings policy.');
    };
    res = await sw.handleMessage({
      target: 'background',
      type: 'CMD_EXTRACT_ACTIVE_TAB',
      mode: 'auto',
    });
    assert.ok(res.ok && 'snapshot' in res);
    assert.equal(res.snapshot.extractionError?.code, 'CORP_POLICY_BLOCKED');

    // 4. file:// PDF when disallowed -> FILE_ACCESS_REQUIRED (no executeScript call)
    currentTab = {
      id: 4,
      windowId: 1,
      url: 'file:///Users/demo/paper.pdf',
      title: 'paper.pdf',
    };
    fileAllowed = false;
    let scriptCalledForFile = false;
    scriptImpl = async () => {
      scriptCalledForFile = true;
      return [];
    };
    res = await sw.handleMessage({
      target: 'background',
      type: 'CMD_EXTRACT_ACTIVE_TAB',
      mode: 'auto',
    });
    assert.equal(scriptCalledForFile, false);
    assert.ok(res.ok && 'snapshot' in res);
    assert.equal(res.snapshot.extractionError?.code, 'FILE_ACCESS_REQUIRED');

    // 5. file:// PDF when allowed -> OFFSCREEN_FETCH_PARSE_PDF -> loads PDF DocumentModel
    fileAllowed = true;
    res = await sw.handleMessage({
      target: 'background',
      type: 'CMD_EXTRACT_ACTIVE_TAB',
      mode: 'auto',
    });
    assert.equal(scriptCalledForFile, false);
    assert.ok(
      offscreenCalls.some((c) => c.type === 'OFFSCREEN_FETCH_PARSE_PDF'),
    );
    assert.ok(res.ok && 'snapshot' in res);
    assert.equal(res.snapshot.document?.sourceType, 'pdf');
    await sw.handleMessage({ target: 'background', type: 'CMD_STOP' });
  });

  it('guards offscreen creation with an in-flight singleton mutex and swallows broadcast errors', async () => {
    let hasOffscreen = false;
    let createCalls = 0;
    const offscreen = createEngineOffscreenAdapter();

    const sw = createServiceWorkerController({
      settingsStore: createSettingsStore(createMockStorageArea()),
      sessionStorage: null, // Verify missing chrome.storage.session is handled gracefully
      offscreen: {
        async createDocument() {
          createCalls += 1;
          await new Promise((r) => setTimeout(r, 20));
          hasOffscreen = true;
        },
      },
      runtime: {
        async getContexts() {
          return hasOffscreen ? [{ contextType: 'OFFSCREEN_DOCUMENT' }] : [];
        },
      },
      sendOffscreenMessage: (msg) => offscreen.handleMessage(msg),
      broadcastMessage: async () => {
        throw new Error('Could not establish connection. Receiving end does not exist.');
      },
    });

    await Promise.all([
      sw.ensureOffscreenDocument(),
      sw.ensureOffscreenDocument(),
      sw.ensureOffscreenDocument(),
      sw.ensureOffscreenDocument(),
    ]);
    assert.equal(createCalls, 1);

    // Ensure broadcast failure never fails CMD_GET_SNAPSHOT or CMD_UPDATE_SETTINGS
    const res = await sw.handleMessage({
      target: 'background',
      type: 'CMD_UPDATE_SETTINGS',
      settings: { theme: 'dark' },
    });
    assert.equal(res.ok, true);
  });

  it('rehydrates restarted offscreen at cached chunk/speed and resumes via OFFSCREEN_PLAY + navigates paragraphs cleanly', async () => {
    const doc = makeSampleDoc('doc_rehydrate');
    const storage = createMockStorageArea();
    const sessionStorage = createMockStorageArea();

    let offscreenExists = true;
    const sentToOffscreen: OffscreenMessage[] = [];
    const broadcasts: RuntimeMessage[] = [];

    const createOffscreen = () => createEngineOffscreenAdapter();

    let activeOffscreen = createOffscreen();

    const sw = createServiceWorkerController({
      settingsStore: createSettingsStore(storage),
      sessionStorage,
      offscreen: {
        async createDocument() {
          offscreenExists = true;
        },
      },
      runtime: {
        async getContexts() {
          return offscreenExists ? [{ contextType: 'OFFSCREEN_DOCUMENT' }] : [];
        },
      },
      sendOffscreenMessage: async (msg) => {
        sentToOffscreen.push(msg);
        return activeOffscreen.handleMessage(msg);
      },
      broadcastMessage: async (msg) => {
        broadcasts.push(msg);
      },
    });

    // 1. Load document (paused/idle), jump to chunk 3 via CMD_JUMP_TO_BLOCK('blk_2'), set speed 1.5, then pause
    await sw.handleMessage({
      target: 'background',
      type: 'CMD_LOAD_DOCUMENT',
      document: doc,
      autoPlay: false,
    });
    await sw.handleMessage({
      target: 'background',
      type: 'CMD_SET_SPEED',
      speed: 1.5,
    });
    await sw.handleMessage({
      target: 'background',
      type: 'CMD_JUMP_TO_BLOCK',
      blockId: 'blk_2',
      autoPlay: true,
    });
    await sw.handleMessage({
      target: 'background',
      type: 'CMD_PAUSE',
    });

    const preRestartSnap = sw.getSnapshot();
    assert.equal(preRestartSnap.playback.status, 'paused');
    assert.equal(preRestartSnap.playback.currentChunkIndex, 3);
    assert.equal(preRestartSnap.playback.speed, 1.5);

    // 2. Simulate Chrome terminating idle offscreen document -> fresh empty offscreen instance
    offscreenExists = false;
    activeOffscreen = createOffscreen();
    sentToOffscreen.length = 0;

    // 3. Trigger CMD_RESUME (via keyboard command 'toggle-play-pause') after offscreen restart
    await sw.handleCommand('toggle-play-pause');

    const loadCall = sentToOffscreen.find((m) => m.type === 'OFFSCREEN_LOAD_DOC');
    assert.ok(loadCall && loadCall.type === 'OFFSCREEN_LOAD_DOC');
    assert.equal(loadCall.autoPlay, false);
    assert.equal(loadCall.initialChunkIndex, 3);
    assert.equal(loadCall.initialSpeed, 1.5);

    // CRITICAL: Must dispatch OFFSCREEN_PLAY (not OFFSCREEN_RESUME) because freshly loaded engine starts 'idle'
    const playCall = sentToOffscreen.find((m) => m.type === 'OFFSCREEN_PLAY');
    assert.ok(playCall && playCall.type === 'OFFSCREEN_PLAY');
    assert.equal(playCall.fromChunkIndex, 3);
    assert.equal(
      sentToOffscreen.some((m) => m.type === 'OFFSCREEN_RESUME'),
      false,
    );

    const resumedSnap = sw.getSnapshot();
    assert.equal(resumedSnap.playback.status, 'playing');
    assert.equal(resumedSnap.playback.currentChunkIndex, 3);

    // 4. Test EVT_PLAYBACK_STATE broadcast sync + paragraph navigation across offscreen restart
    const updatedPlayback: PlaybackState = {
      ...resumedSnap.playback,
      status: 'paused',
      currentChunkIndex: 4,
      currentBlockId: 'blk_3',
    };
    await sw.handleBroadcastEvent({
      target: 'broadcast',
      type: 'EVT_PLAYBACK_STATE',
      playback: updatedPlayback,
    });

    // Simulate second offscreen restart AND fresh Service Worker controller restoring from chrome.storage.session!
    offscreenExists = false;
    activeOffscreen = createOffscreen();
    sentToOffscreen.length = 0;

    const swRestarted = createServiceWorkerController({
      settingsStore: createSettingsStore(storage),
      sessionStorage,
      offscreen: {
        async createDocument() {
          offscreenExists = true;
        },
      },
      runtime: {
        async getContexts() {
          return offscreenExists ? [{ contextType: 'OFFSCREEN_DOCUMENT' }] : [];
        },
      },
      sendOffscreenMessage: async (msg) => {
        sentToOffscreen.push(msg);
        return activeOffscreen.handleMessage(msg);
      },
      broadcastMessage: async () => {},
    });

    // Send CMD_PREV_PARAGRAPH on restarted SW + restarted offscreen -> blk_3 (idx 4) -> blk_2 (idx 3), autoPlay: false
    const prevParaRes = await swRestarted.handleMessage({
      target: 'background',
      type: 'CMD_PREV_PARAGRAPH',
    });
    assert.ok(prevParaRes.ok && 'state' in prevParaRes);
    assert.equal(prevParaRes.state.currentChunkIndex, 3);
    assert.equal(prevParaRes.state.currentBlockId, 'blk_2');
    assert.equal(prevParaRes.state.status, 'idle'); // Did not auto-play since cached status was 'paused'

    const seekCall = sentToOffscreen.find((m) => m.type === 'OFFSCREEN_SEEK_CHUNK');
    assert.ok(seekCall && seekCall.type === 'OFFSCREEN_SEEK_CHUNK');
    assert.equal(seekCall.chunkIndex, 3);
    assert.equal(seekCall.autoPlay, false);

    // Verify CMD_NEXT_PARAGRAPH moves forward to blk_3 (chunk 4)
    const nextParaRes = await swRestarted.handleMessage({
      target: 'background',
      type: 'CMD_NEXT_PARAGRAPH',
    });
    assert.ok(nextParaRes.ok && 'state' in nextParaRes);
    assert.equal(nextParaRes.state.currentChunkIndex, 4);

    await swRestarted.handleMessage({ target: 'background', type: 'CMD_STOP' });
    assert.ok(broadcasts.length > 0);
  });

  it('passes settings before CMD_LIST_VOICES even when no document is loaded', async () => {
    const storage = createMockStorageArea({
      chrome_reader_settings_v1: {
        ...DEFAULT_SETTINGS,
      },
    });
    const sent: OffscreenMessage[] = [];
    const offscreen = createEngineOffscreenAdapter();

    const sw = createServiceWorkerController({
      settingsStore: createSettingsStore(storage),
      sessionStorage: createMockStorageArea(),
      offscreen: { async createDocument() {} },
      runtime: {
        async getContexts() {
          return [{ contextType: 'OFFSCREEN_DOCUMENT' }];
        },
      },
      sendOffscreenMessage: async (msg) => {
        sent.push(msg);
        return offscreen.handleMessage(msg);
      },
      broadcastMessage: async () => {},
    });

    const res = await sw.handleMessage({
      target: 'background',
      type: 'CMD_LIST_VOICES',
    });
    assert.ok(res.ok && 'voices' in res);
    assert.equal(res.voices.length, 1);
    assert.equal(res.voices[0].id, 'en-US-Local');
    assert.ok(sent.some((m) => m.type === 'OFFSCREEN_UPDATE_SETTINGS'));
  });

  it('serializes concurrent CMD_PLAY + CMD_STOP and [CMD_PLAY, CMD_NEXT_SENTENCE, CMD_STOP] with single offscreen hydration', async () => {
    const doc = makeSampleDoc('doc_concurrent');
    const storage = createMockStorageArea();
    const sessionStorage = createMockStorageArea();
    const offscreen = createEngineOffscreenAdapter();

    let offscreenExists = true;
    const callOrder: string[] = [];

    const sw = createServiceWorkerController({
      settingsStore: createSettingsStore(storage),
      sessionStorage,
      offscreen: {
        async createDocument() {
          offscreenExists = true;
        },
      },
      runtime: {
        async getContexts() {
          return offscreenExists ? [{ contextType: 'OFFSCREEN_DOCUMENT' }] : [];
        },
      },
      sendOffscreenMessage: async (msg) => {
        callOrder.push(msg.type);
        // Simulate slow OFFSCREEN_PLAY (35ms) vs fast OFFSCREEN_STOP (2ms)
        if (msg.type === 'OFFSCREEN_PLAY') {
          await new Promise((r) => setTimeout(r, 35));
        } else if (msg.type === 'OFFSCREEN_STOP') {
          await new Promise((r) => setTimeout(r, 2));
        }
        return offscreen.handleMessage(msg);
      },
      broadcastMessage: async () => {},
    });

    // Load document with autoPlay=false first
    await sw.handleMessage({
      target: 'background',
      type: 'CMD_LOAD_DOCUMENT',
      document: doc,
      autoPlay: false,
    });

    // 1. Fire CMD_PLAY followed 5ms later by CMD_STOP (with slow PLAY / fast STOP)
    callOrder.length = 0;
    const pPlay = sw.handleMessage({ target: 'background', type: 'CMD_PLAY' });
    await new Promise((r) => setTimeout(r, 5));
    const pStop = sw.handleMessage({ target: 'background', type: 'CMD_STOP' });

    const [playRes, stopRes] = await Promise.all([pPlay, pStop]);
    assert.equal(playRes.ok, true);
    assert.equal(stopRes.ok, true);
    assert.equal(sw.getSnapshot().playback.status, 'stopped');

    const playIdx = callOrder.indexOf('OFFSCREEN_PLAY');
    const stopIdx = callOrder.indexOf('OFFSCREEN_STOP');
    assert.ok(playIdx >= 0 && stopIdx > playIdx);

    // 2. Simulate unhydrated offscreen restart, then fire [CMD_PLAY, CMD_NEXT_SENTENCE, CMD_STOP] concurrently!
    offscreenExists = false;
    const freshOffscreen = createEngineOffscreenAdapter();
    const sent2: string[] = [];

    const sw2 = createServiceWorkerController({
      settingsStore: createSettingsStore(storage),
      sessionStorage,
      offscreen: {
        async createDocument() {
          offscreenExists = true;
        },
      },
      runtime: {
        async getContexts() {
          return offscreenExists ? [{ contextType: 'OFFSCREEN_DOCUMENT' }] : [];
        },
      },
      sendOffscreenMessage: async (msg) => {
        sent2.push(msg.type);
        if (msg.type === 'OFFSCREEN_LOAD_DOC') {
          await new Promise((r) => setTimeout(r, 15));
        } else if (msg.type === 'OFFSCREEN_PLAY') {
          await new Promise((r) => setTimeout(r, 35));
        } else if (msg.type === 'OFFSCREEN_SEEK_CHUNK') {
          await new Promise((r) => setTimeout(r, 10));
        } else if (msg.type === 'OFFSCREEN_STOP') {
          await new Promise((r) => setTimeout(r, 2));
        }
        return freshOffscreen.handleMessage(msg);
      },
      broadcastMessage: async () => {},
    });

    // Trigger concurrently WITHOUT awaiting between calls (also ensure CMD_GET_SNAPSHOT remains responsive)
    const cPlay = sw2.handleMessage({ target: 'background', type: 'CMD_PLAY' });
    const cNext = sw2.handleMessage({
      target: 'background',
      type: 'CMD_NEXT_SENTENCE',
    });
    const cStop = sw2.handleMessage({ target: 'background', type: 'CMD_STOP' });
    const cSnap = await sw2.handleMessage({
      target: 'background',
      type: 'CMD_GET_SNAPSHOT',
    });
    assert.equal(cSnap.ok, true);

    await Promise.all([cPlay, cNext, cStop]);

    // OFFSCREEN_LOAD_DOC must have been called strictly ONCE across all 3 concurrent commands
    assert.equal(
      sent2.filter((t) => t === 'OFFSCREEN_LOAD_DOC').length,
      1,
    );

    // Strict execution order: LOAD_DOC -> PLAY -> SEEK_CHUNK -> STOP
    const iLoad = sent2.indexOf('OFFSCREEN_LOAD_DOC');
    const iPlay = sent2.indexOf('OFFSCREEN_PLAY');
    const iSeek = sent2.indexOf('OFFSCREEN_SEEK_CHUNK');
    const iStop = sent2.indexOf('OFFSCREEN_STOP');
    assert.ok(iLoad >= 0 && iPlay > iLoad && iSeek > iPlay && iStop > iSeek);

    // Final snapshot must reflect STOP, not stale PLAY
    assert.equal(sw2.getSnapshot().playback.status, 'stopped');

    // 3. Also verify handleCommand('toggle-play-pause') followed concurrently by CMD_STOP preserves order
    sent2.length = 0;
    const pToggle = sw2.handleCommand('toggle-play-pause');
    const pStop2 = sw2.handleMessage({ target: 'background', type: 'CMD_STOP' });
    await Promise.all([pToggle, pStop2]);
    assert.equal(sw2.getSnapshot().playback.status, 'stopped');
    assert.ok(
      sent2.indexOf('OFFSCREEN_STOP') > sent2.indexOf('OFFSCREEN_PLAY'),
    );
  });
});

describe('ServiceWorker In-Page Highlight Sync', () => {
  it('injects highlight CSS, syncs CR_HIGHLIGHT_CHUNK across transport/broadcasts/settings, and persists sourceTabId', async () => {
    const settingsStorage = createMockStorageArea();
    const sessionStorage = createMockStorageArea();
    const offscreen = createEngineOffscreenAdapter();

    const insertCssCalls: Array<{ tabId: number; css?: string }> = [];
    const tabMessages: Array<{ tabId: number; msg: RuntimeMessage }> = [];
    let shouldRejectTabSend = false;

    const createSw = () =>
      createServiceWorkerController({
        settingsStore: createSettingsStore(settingsStorage),
        sessionStorage,
        tabs: {
          query: async () => [
            { id: 42, windowId: 1, url: 'https://example.com/article', title: 'Art' },
          ],
          sendMessage: async (tabId, message) => {
            tabMessages.push({ tabId, msg: message as RuntimeMessage });
            if (shouldRejectTabSend) {
              throw new Error('Receiving end does not exist');
            }
            return { ok: true };
          },
        },
        scripting: {
          executeScript: async (inj) => {
            if (inj.files) return [{ result: undefined }];
            return [
              {
                result: {
                  kind: 'blocks',
                  sourceType: 'article',
                  title: 'Test Article',
                  url: 'https://example.com/article',
                  htmlLang: 'en-US',
                  blocks: [
                    { kind: 'h1', headingLevel: 1, text: 'Heading One' },
                    { kind: 'p', text: 'First sentence. Second sentence.' },
                    { kind: 'p', text: 'Paragraph two.' },
                  ],
                },
              },
            ] as never;
          },
          insertCSS: async (inj) => {
            insertCssCalls.push({ tabId: inj.target.tabId, css: inj.css });
          },
          removeCSS: async () => {},
        },
        offscreen: {
          createDocument: async () => {},
          hasDocument: async () => true,
        },
        runtime: {
          getContexts: async () => [{ contextType: 'OFFSCREEN_DOCUMENT' }],
          getURL: (rel) => `chrome-extension://test/${rel}`,
        },
        detectLanguage: async () => ({
          isReliable: true,
          languages: [{ language: 'en', percentage: 99 }],
        }),
        sendOffscreenMessage: offscreen.handleMessage,
        broadcastMessage: async () => {},
      });

    const sw = createSw();
    offscreen.engine.subscribe((st) => {
      void sw.handleBroadcastEvent({
        target: 'broadcast',
        type: 'EVT_PLAYBACK_STATE',
        playback: st,
      });
    });

    // 1. Extract article on tab 42 -> injects CSS and sends CR_HIGHLIGHT_CHUNK(chunk 0)
    await sw.handleMessage({
      target: 'background',
      type: 'CMD_EXTRACT_ACTIVE_TAB',
      mode: 'article',
    });
    assert.equal(insertCssCalls.length, 1);
    assert.equal(insertCssCalls[0].tabId, 42);
    assert.ok(insertCssCalls[0].css?.includes('::highlight(chrome-reader-chunk)'));

    const firstChunkMsg = tabMessages.find(
      (m) => m.msg.target === 'content' && m.msg.type === 'CR_HIGHLIGHT_CHUNK',
    );
    assert.ok(firstChunkMsg && firstChunkMsg.tabId === 42);
    if (firstChunkMsg.msg.target === 'content' && firstChunkMsg.msg.type === 'CR_HIGHLIGHT_CHUNK') {
      assert.equal(firstChunkMsg.msg.chunkIndex, 0);
    }

    // 2. Next sentence -> sends chunk 1; pause -> retains highlight (no CR_HIGHLIGHT_CLEAR)
    tabMessages.length = 0;
    await sw.handleMessage({ target: 'background', type: 'CMD_NEXT_SENTENCE' });
    assert.ok(
      tabMessages.some(
        (m) =>
          m.msg.target === 'content' &&
          m.msg.type === 'CR_HIGHLIGHT_CHUNK' &&
          m.msg.chunkIndex === 1,
      ),
    );

    tabMessages.length = 0;
    await sw.handleMessage({ target: 'background', type: 'CMD_PAUSE' });
    assert.equal(
      tabMessages.some(
        (m) => m.msg.target === 'content' && m.msg.type === 'CR_HIGHLIGHT_CLEAR',
      ),
      false,
    );

    // 3. Simulate SW restart from sessionStorage -> sourceTabId=42 restored!
    const swRestarted = createSw();
    tabMessages.length = 0;
    await swRestarted.handleMessage({
      target: 'background',
      type: 'CMD_JUMP_TO_BLOCK',
      blockId: 'blk_2',
      autoPlay: true,
    });
    assert.ok(
      tabMessages.some(
        (m) =>
          m.tabId === 42 &&
          m.msg.target === 'content' &&
          m.msg.type === 'CR_HIGHLIGHT_CHUNK' &&
          m.msg.blockIndex === 2,
      ),
    );

    // 4. Toggle pageHighlight OFF -> sends CR_HIGHLIGHT_CLEAR; toggle ON -> re-sends CR_HIGHLIGHT_CHUNK
    tabMessages.length = 0;
    await swRestarted.handleMessage({
      target: 'background',
      type: 'CMD_UPDATE_SETTINGS',
      settings: { pageHighlight: false },
    });
    assert.ok(
      tabMessages.some(
        (m) => m.tabId === 42 && m.msg.target === 'content' && m.msg.type === 'CR_HIGHLIGHT_CLEAR',
      ),
    );

    tabMessages.length = 0;
    await swRestarted.handleMessage({
      target: 'background',
      type: 'CMD_UPDATE_SETTINGS',
      settings: { pageHighlight: true },
    });
    assert.ok(
      tabMessages.some(
        (m) =>
          m.tabId === 42 &&
          m.msg.target === 'content' &&
          m.msg.type === 'CR_HIGHLIGHT_CHUNK' &&
          m.msg.blockIndex === 2,
      ),
    );

    // 5. Rejected tabs.sendMessage never fails playback
    shouldRejectTabSend = true;
    const nextRes = await swRestarted.handleMessage({
      target: 'background',
      type: 'CMD_PREV_SENTENCE',
    });
    assert.equal(nextRes.ok, true);
    shouldRejectTabSend = false;

    // 6. CMD_STOP clears highlight
    tabMessages.length = 0;
    await swRestarted.handleMessage({ target: 'background', type: 'CMD_STOP' });
    assert.ok(
      tabMessages.some(
        (m) => m.tabId === 42 && m.msg.target === 'content' && m.msg.type === 'CR_HIGHLIGHT_CLEAR',
      ),
    );

    // 7. Loading pasted document clears previous web tab highlight
    await swRestarted.handleMessage({ target: 'background', type: 'CMD_PLAY', fromChunkIndex: 0 });
    tabMessages.length = 0;
    await swRestarted.handleMessage({
      target: 'background',
      type: 'CMD_LOAD_DOCUMENT',
      document: makeSampleDoc('doc_pasted_override'),
      autoPlay: true,
    });
    assert.ok(
      tabMessages.some(
        (m) => m.tabId === 42 && m.msg.target === 'content' && m.msg.type === 'CR_HIGHLIGHT_CLEAR',
      ),
    );
  });

  it('supports allFrames selection extraction, subframe highlight routing, windowId targeting, file:// PDF selection guidance, and selection-aware errors', async () => {
    const settingsStorage = createMockStorageArea();
    const sessionStorage = createMockStorageArea();
    const offscreen = createEngineOffscreenAdapter();

    const queryCalls: Array<{
      active?: boolean;
      lastFocusedWindow?: boolean;
      windowId?: number;
    }> = [];
    const executeTargets: Array<{
      tabId: number;
      allFrames?: boolean;
      frameIds?: number[];
      isFile?: boolean;
    }> = [];
    const removeCssTargets: Array<{ tabId: number; frameIds?: number[] }> = [];
    const insertCssTargets: Array<{ tabId: number; frameIds?: number[] }> = [];
    const sentTabMessages: Array<{
      tabId: number;
      msg: RuntimeMessage;
      options?: { frameId?: number };
    }> = [];
    const offscreenCalls: OffscreenMessage[] = [];

    let tabsByQuery: TabLike[] = [
      { id: 55, windowId: 12, url: 'https://example.com/host', title: 'Host Page' },
    ];
    let executeHandler: (inj: {
      target: { tabId: number; allFrames?: boolean; frameIds?: number[] };
      files?: string[];
    }) => Promise<Array<{ frameId?: number; result?: unknown }>> = async (inj) => {
      if (inj.files) {
        return [{ frameId: 0, result: undefined }, { frameId: 7, result: undefined }];
      }
      return [
        {
          frameId: 0,
          result: {
            kind: 'error',
            errorCode: 'EMPTY_CONTENT',
            message: 'No readable text is currently selected on this page.',
          },
        },
        {
          frameId: 7,
          result: {
            kind: 'blocks',
            sourceType: 'selection',
            title: 'Iframe Selection',
            url: 'https://example.com/iframe',
            htmlLang: 'en-US',
            blocks: [{ kind: 'p', text: 'Selected iframe text sentence one. Sentence two.' }],
          },
        },
      ];
    };

    const makeSw = () =>
      createServiceWorkerController({
        settingsStore: createSettingsStore(settingsStorage),
        sessionStorage,
        tabs: {
          query: async (q) => {
            queryCalls.push(q);
            return tabsByQuery;
          },
          sendMessage: async (tabId, message, options) => {
            sentTabMessages.push({
              tabId,
              msg: message as RuntimeMessage,
              ...(options !== undefined ? { options } : {}),
            });
            return { ok: true };
          },
        },
        scripting: {
          executeScript: async (inj) => {
            executeTargets.push({
              ...inj.target,
              isFile: Boolean(inj.files),
            });
            return executeHandler(inj) as never;
          },
          removeCSS: async (inj) => {
            removeCssTargets.push(inj.target);
          },
          insertCSS: async (inj) => {
            insertCssTargets.push(inj.target);
          },
        },
        extension: {
          isAllowedFileSchemeAccess: async () => true,
        },
        offscreen: {
          createDocument: async () => {},
          hasDocument: async () => true,
        },
        runtime: {
          getContexts: async () => [{ contextType: 'OFFSCREEN_DOCUMENT' }],
        },
        detectLanguage: async () => ({
          isReliable: true,
          languages: [{ language: 'en', percentage: 99 }],
        }),
        sendOffscreenMessage: async (msg) => {
          offscreenCalls.push(msg);
          return offscreen.handleMessage(msg);
        },
        broadcastMessage: async () => {},
      });

    const sw = makeSw();

    // 1. windowId targeting + allFrames: true iframe selection + subframe CSS/message routing
    const iframeRes = await sw.handleMessage({
      target: 'background',
      type: 'CMD_EXTRACT_ACTIVE_TAB',
      mode: 'selection',
      windowId: 12,
    });
    assert.ok(iframeRes.ok && 'snapshot' in iframeRes);
    assert.deepEqual(queryCalls[0], { active: true, windowId: 12 });
    assert.equal(executeTargets[0].allFrames, true);
    assert.equal(executeTargets[1].allFrames, true);
    assert.equal(iframeRes.snapshot.document?.sourceType, 'selection');
    assert.deepEqual(removeCssTargets[0], { tabId: 55, frameIds: [7] });
    assert.deepEqual(insertCssTargets[0], { tabId: 55, frameIds: [7] });

    const firstSubframeHighlight = sentTabMessages.find(
      (m) => m.msg.target === 'content' && m.msg.type === 'CR_HIGHLIGHT_CHUNK',
    );
    assert.deepEqual(firstSubframeHighlight?.options, { frameId: 7 });

    // Verify sourceFrameId=7 persists across SW restart for both CR_HIGHLIGHT_CHUNK and CR_HIGHLIGHT_CLEAR
    const swRestarted = makeSw();
    sentTabMessages.length = 0;
    await swRestarted.handleMessage({ target: 'background', type: 'CMD_NEXT_SENTENCE' });
    const restartedChunkMsg = sentTabMessages.find(
      (m) => m.msg.target === 'content' && m.msg.type === 'CR_HIGHLIGHT_CHUNK',
    );
    assert.deepEqual(restartedChunkMsg?.options, { frameId: 7 });

    sentTabMessages.length = 0;
    await swRestarted.handleMessage({ target: 'background', type: 'CMD_STOP' });
    const clearMsg = sentTabMessages.find(
      (m) => m.msg.target === 'content' && m.msg.type === 'CR_HIGHLIGHT_CLEAR',
    );
    assert.deepEqual(clearMsg?.options, { frameId: 7 });

    // 2. windowId fallback when window query returns empty
    queryCalls.length = 0;
    let queryCount = 0;
    const swFallbackWin = createServiceWorkerController({
      settingsStore: createSettingsStore(settingsStorage),
      sessionStorage: createMockStorageArea(),
      tabs: {
        query: async (q) => {
          queryCalls.push(q);
          queryCount += 1;
          if (queryCount === 1) {
            return [];
          }
          return [
            { id: 88, windowId: 99, url: 'https://example.com/other', title: 'Other' },
          ];
        },
      },
      scripting: {
        executeScript: async (inj) => {
          if (inj.files) return [{ frameId: 0, result: undefined }];
          return [
            {
              frameId: 0,
              result: {
                kind: 'blocks',
                sourceType: 'article',
                title: 'Other',
                url: 'https://example.com/other',
                blocks: [{ kind: 'p', text: 'Fallback window article.' }],
              },
            },
          ] as never;
        },
      },
      offscreen: { createDocument: async () => {}, hasDocument: async () => true },
      runtime: { getContexts: async () => [{ contextType: 'OFFSCREEN_DOCUMENT' }] },
      detectLanguage: async () => ({
        isReliable: true,
        languages: [{ language: 'en', percentage: 99 }],
      }),
      sendOffscreenMessage: offscreen.handleMessage,
      broadcastMessage: async () => {},
    });
    const fallbackRes = await swFallbackWin.handleMessage({
      target: 'background',
      type: 'CMD_EXTRACT_ACTIVE_TAB',
      mode: 'article',
      windowId: 500,
    });
    assert.ok(fallbackRes.ok && 'snapshot' in fallbackRes);
    assert.deepEqual(queryCalls, [
      { active: true, windowId: 500 },
      { active: true, lastFocusedWindow: true },
    ]);

    // 3. When allFrames: true throws a non-permission error, retries once with { tabId }
    executeTargets.length = 0;
    let throwCount = 0;
    executeHandler = async (inj) => {
      if (inj.target.allFrames) {
        throwCount += 1;
        throw new Error('Frame with ID 9 was removed.');
      }
      if (inj.files) return [{ frameId: 0, result: undefined }];
      return [
        {
          frameId: 0,
          result: {
            kind: 'blocks',
            sourceType: 'selection',
            title: 'Main Frame',
            url: 'https://example.com/host',
            blocks: [{ kind: 'p', text: 'Main frame selection survived subframe error.' }],
          },
        },
      ];
    };
    const retryRes = await swRestarted.handleMessage({
      target: 'background',
      type: 'CMD_EXTRACT_ACTIVE_TAB',
      mode: 'selection',
    });
    assert.equal(throwCount, 1);
    assert.ok(retryRes.ok && 'snapshot' in retryRes);
    assert.equal(
      retryRes.snapshot.document?.chunks[0].text,
      'Main frame selection survived subframe error.',
    );
    assert.equal(executeTargets.at(-1)?.allFrames, undefined);

    // 4. When allFrames: true throws Cannot access / policy error, do NOT retry/hide it
    executeTargets.length = 0;
    tabsByQuery = [{ id: 56, windowId: 12, url: undefined }];
    executeHandler = async () => {
      throw new Error('Cannot access contents of the page.');
    };
    const permErrRes = await swRestarted.handleMessage({
      target: 'background',
      type: 'CMD_EXTRACT_ACTIVE_TAB',
      mode: 'selection',
    });
    assert.equal(executeTargets.length, 1);
    assert.ok(permErrRes.ok && 'snapshot' in permErrRes);
    assert.equal(permErrRes.snapshot.extractionError?.code, 'ACTIVE_TAB_REQUIRED');
    assert.match(
      permErrRes.snapshot.extractionError?.message ?? '',
      /Read selected text aloud/,
    );
    assert.match(
      permErrRes.snapshot.extractionError?.message ?? '',
      /Alt\+Shift\+R/,
    );

    const corpSelErr = mapExecuteScriptError(
      new Error('This page cannot be scripted due to an ExtensionsSettings policy.'),
      'https://docs.google.com/document/d/123/edit',
      'selection',
    );
    assert.equal(corpSelErr.code, 'CORP_POLICY_BLOCKED');
    assert.match(corpSelErr.message, /Read selected text aloud/);

    // 5. file:// PDF + mode === 'selection' without selectionText returns guidance without parsing PDF
    offscreenCalls.length = 0;
    executeTargets.length = 0;
    tabsByQuery = [
      { id: 57, windowId: 12, url: 'file:///Users/demo/manual.pdf', title: 'manual.pdf' },
    ];
    const filePdfSelRes = await swRestarted.handleMessage({
      target: 'background',
      type: 'CMD_EXTRACT_ACTIVE_TAB',
      mode: 'selection',
    });
    assert.ok(filePdfSelRes.ok && 'snapshot' in filePdfSelRes);
    assert.equal(filePdfSelRes.snapshot.extractionError?.code, 'EMPTY_CONTENT');
    assert.match(
      filePdfSelRes.snapshot.extractionError?.message ?? '',
      /Read selected text aloud/,
    );
    assert.equal(
      offscreenCalls.some((c) => c.type === 'OFFSCREEN_FETCH_PARSE_PDF'),
      false,
    );
    assert.equal(executeTargets.length, 0);

    await swRestarted.handleMessage({ target: 'background', type: 'CMD_STOP' });
  });

  it('queues EVT_PLAYBACK_STATE without dropping during in-flight commands, targets frameId: 0 and origin: USER, forwards info.frameId, and surfaces Corp notice on selection fallback', async () => {
    const settingsStorage = createMockStorageArea();
    const sessionStorage = createMockStorageArea();
    const offscreen = createEngineOffscreenAdapter();

    const insertCssCalls: Array<{
      target: { tabId: number; frameIds?: number[] };
      origin?: string;
    }> = [];
    const removeCssCalls: Array<{
      target: { tabId: number; frameIds?: number[] };
      origin?: string;
    }> = [];
    const sentTabMessages: Array<{
      tabId: number;
      msg: RuntimeMessage;
      options?: { frameId?: number };
    }> = [];
    const executeTargets: Array<{
      tabId: number;
      allFrames?: boolean;
      frameIds?: number[];
    }> = [];
    let failFirstSend = true;
    let shouldCorpBlock = false;

    const sw = createServiceWorkerController({
      settingsStore: createSettingsStore(settingsStorage),
      sessionStorage,
      tabs: {
        query: async () => [
          {
            id: 77,
            windowId: 5,
            url: 'https://docs.cloud.google.com/guide',
            title: 'Cloud Guide',
          },
        ],
        sendMessage: async (tabId, message, options) => {
          sentTabMessages.push({
            tabId,
            msg: message as RuntimeMessage,
            ...(options !== undefined ? { options } : {}),
          });
          if (failFirstSend) {
            failFirstSend = false;
            throw new Error('Could not establish connection. Receiving end does not exist.');
          }
          return { ok: true };
        },
      },
      scripting: {
        executeScript: async (inj) => {
          executeTargets.push(inj.target);
          if (shouldCorpBlock) {
            throw new Error(
              'This page cannot be scripted due to an ExtensionsSettings policy.',
            );
          }
          if (inj.files) return [{ frameId: 0, result: undefined }];
          return [
            {
              frameId: 0,
              result: {
                kind: 'blocks',
                sourceType: 'article',
                title: 'Cloud Guide',
                url: 'https://docs.cloud.google.com/guide',
                blocks: [
                  { kind: 'h1', headingLevel: 1, text: 'Cloud Guide' },
                  { kind: 'p', text: 'First sentence. Second sentence.' },
                ],
              },
            },
          ] as never;
        },
        removeCSS: async (inj) => {
          removeCssCalls.push({ target: inj.target, origin: inj.origin });
        },
        insertCSS: async (inj) => {
          insertCssCalls.push({ target: inj.target, origin: inj.origin });
        },
      },
      offscreen: { createDocument: async () => {}, hasDocument: async () => true },
      runtime: {
        getContexts: async () => [{ contextType: 'OFFSCREEN_DOCUMENT' }],
      },
      detectLanguage: async () => ({
        isReliable: true,
        languages: [{ language: 'en', percentage: 99 }],
      }),
      sendOffscreenMessage: async (msg) => {
        if (msg.type === 'OFFSCREEN_SET_SPEED') {
          await new Promise((r) => setTimeout(r, 25));
        }
        return offscreen.handleMessage(msg);
      },
      broadcastMessage: async () => {},
    });

    // 1. Article extraction targets frameId: 0 with origin: 'USER' and retries highlight when first send fails
    await sw.handleMessage({
      target: 'background',
      type: 'CMD_EXTRACT_ACTIVE_TAB',
      mode: 'article',
    });
    assert.deepEqual(removeCssCalls[0], {
      target: { tabId: 77, frameIds: [0] },
      origin: 'USER',
    });
    assert.deepEqual(insertCssCalls[0], {
      target: { tabId: 77, frameIds: [0] },
      origin: 'USER',
    });
    assert.deepEqual(sentTabMessages[0]?.options, { frameId: 0 });

    // Because first sendMessage rejected, lastSentHighlightKey was NOT poisoned; re-syncing chunk 0 works!
    const docId = sw.getSnapshot().document!.docId;
    sentTabMessages.length = 0;
    const speedPromise = sw.handleMessage({
      target: 'background',
      type: 'CMD_SET_SPEED',
      speed: 1.25,
    });
    // Fire EVT_PLAYBACK_STATE WHILE CMD_SET_SPEED is still awaiting!
    const broadcastPromise = sw.handleBroadcastEvent({
      target: 'broadcast',
      type: 'EVT_PLAYBACK_STATE',
      playback: {
        ...sw.getSnapshot().playback,
        docId,
        status: 'playing',
        currentChunkIndex: 1,
        currentBlockId: 'blk_1',
      },
    });
    // Also fire stale docId event -> must be ignored
    const stalePromise = sw.handleBroadcastEvent({
      target: 'broadcast',
      type: 'EVT_PLAYBACK_STATE',
      playback: {
        ...sw.getSnapshot().playback,
        docId: 'doc_stale_other',
        status: 'playing',
        currentChunkIndex: 0,
      },
    });
    await Promise.all([speedPromise, broadcastPromise, stalePromise]);
    assert.equal(sw.getSnapshot().playback.currentChunkIndex, 1);
    assert.equal(sw.getSnapshot().playback.docId, docId);
    assert.ok(
      sentTabMessages.some(
        (m) =>
          m.msg.target === 'content' &&
          m.msg.type === 'CR_HIGHLIGHT_CHUNK' &&
          m.msg.chunkIndex === 1 &&
          m.options?.frameId === 0,
      ),
    );

    // 2. handleContextMenuClicked forwards info.frameId
    executeTargets.length = 0;
    await sw.handleContextMenuClicked(
      {
        menuItemId: MENU_ID_READ_SELECTION,
        selectionText: 'Frame text',
        frameId: 19,
      },
      { id: 77, windowId: 5, url: 'https://docs.cloud.google.com/guide', title: 'Cloud Guide' },
    );
    assert.deepEqual(executeTargets[0], { tabId: 77, frameIds: [19] });

    // 3. CORP_POLICY_BLOCKED selection fallback sets extractionNotice while keeping extractionError null
    shouldCorpBlock = true;
    const corpSelSnap = await sw.handleContextMenuClicked(
      {
        menuItemId: MENU_ID_READ_SELECTION,
        selectionText: 'Looker Studio quickstart\nCreate a new report',
        frameId: 0,
      },
      { id: 77, windowId: 5, url: 'https://docs.cloud.google.com/guide', title: 'Cloud Guide' },
    );
    assert.equal(corpSelSnap.extractionError, null);
    assert.equal(corpSelSnap.extractionNotice?.code, 'CORP_POLICY_BLOCKED');
    assert.match(corpSelSnap.extractionNotice?.message ?? '', /Chrome Enterprise policy/i);
    assert.equal(corpSelSnap.document?.blocks.length, 2);

    await sw.handleMessage({ target: 'background', type: 'CMD_STOP' });
  });

  it('forwards info.frameId on MENU_ID_READ_PAGE, falls back to allFrames for sparse top-frame shells, and surfaces ACTIVE_TAB_REQUIRED notice on cross-origin subframe selection', async () => {
    const settingsStorage = createMockStorageArea();
    const sessionStorage = createMockStorageArea();
    const offscreen = createEngineOffscreenAdapter();

    const executeTargets: Array<{
      tabId: number;
      allFrames?: boolean;
      frameIds?: number[];
      isFile?: boolean;
    }> = [];
    const insertCssTargets: Array<{ tabId: number; frameIds?: number[] }> = [];
    const sentTabMessages: Array<{
      tabId: number;
      msg: RuntimeMessage;
      options?: { frameId?: number };
    }> = [];

    let executeHandler: (inj: {
      target: { tabId: number; allFrames?: boolean; frameIds?: number[] };
      files?: string[];
    }) => Promise<Array<{ frameId?: number; result?: unknown }>> = async () => [];

    const sw = createServiceWorkerController({
      settingsStore: createSettingsStore(settingsStorage),
      sessionStorage,
      tabs: {
        query: async () => [
          {
            id: 91,
            windowId: 3,
            url: 'https://rise.articulate.com/share/lesson',
            title: 'Course Shell',
          },
        ],
        sendMessage: async (tabId, message, options) => {
          sentTabMessages.push({
            tabId,
            msg: message as RuntimeMessage,
            ...(options !== undefined ? { options } : {}),
          });
          return { ok: true };
        },
      },
      scripting: {
        executeScript: async (inj) => {
          executeTargets.push({ ...inj.target, isFile: Boolean(inj.files) });
          return executeHandler(inj) as never;
        },
        insertCSS: async (inj) => {
          insertCssTargets.push(inj.target);
        },
        removeCSS: async () => {},
      },
      offscreen: { createDocument: async () => {}, hasDocument: async () => true },
      runtime: {
        getContexts: async () => [{ contextType: 'OFFSCREEN_DOCUMENT' }],
      },
      detectLanguage: async () => ({
        isReliable: true,
        languages: [{ language: 'en', percentage: 99 }],
      }),
      sendOffscreenMessage: offscreen.handleMessage,
      broadcastMessage: async () => {},
    });

    // 1. MENU_ID_READ_PAGE forwards info.frameId when > 0
    executeTargets.length = 0;
    insertCssTargets.length = 0;
    executeHandler = async (inj) => {
      if (inj.files) return [{ frameId: 12, result: undefined }];
      return [
        {
          frameId: 12,
          result: {
            kind: 'blocks',
            sourceType: 'article',
            title: 'Embedded Lesson',
            url: 'https://rise.articulate.com/share/lesson/frame',
            blocks: [
              { kind: 'h1', headingLevel: 1, text: 'Lesson Heading' },
              {
                kind: 'p',
                text: 'Full embedded frame prose extracted directly via context menu frameId.',
              },
            ],
          },
        },
      ];
    };
    const readPageFrameSnap = await sw.handleContextMenuClicked(
      { menuItemId: MENU_ID_READ_PAGE, frameId: 12 },
      {
        id: 91,
        windowId: 3,
        url: 'https://rise.articulate.com/share/lesson',
        title: 'Course Shell',
      },
    );
    assert.deepEqual(executeTargets.slice(), [
      { tabId: 91, frameIds: [12], isFile: true },
      { tabId: 91, frameIds: [12], isFile: false },
    ]);
    assert.deepEqual(insertCssTargets[0], { tabId: 91, frameIds: [12] });
    assert.equal(readPageFrameSnap.document?.blocks[0].text, 'Lesson Heading');

    // 2. Sparse top-frame shell triggers allFrames: true and selects richer subframe
    executeTargets.length = 0;
    insertCssTargets.length = 0;
    sentTabMessages.length = 0;
    const richIframeProse =
      'By building agents with Gemini platform, teams can orchestrate multi-step workflows, connect enterprise data sources securely, and evaluate output quality continuously across every deployment stage.';
    executeHandler = async (inj) => {
      if (inj.target.allFrames) {
        if (inj.files) {
          return [
            { frameId: 0, result: undefined },
            { frameId: 5, result: undefined },
          ];
        }
        return [
          {
            frameId: 0,
            result: {
              kind: 'blocks',
              sourceType: 'article',
              title: 'Course Shell',
              url: 'https://rise.articulate.com/share/lesson',
              blocks: [{ kind: 'h1', headingLevel: 1, text: 'Course Shell' }],
            },
          },
          {
            frameId: 5,
            result: {
              kind: 'blocks',
              sourceType: 'article',
              title: 'Key Takeaway',
              url: 'https://content.example.com/lesson-body',
              blocks: [
                { kind: 'h2', headingLevel: 2, text: 'Key takeaway' },
                { kind: 'p', text: richIframeProse },
              ],
            },
          },
        ];
      }
      if (inj.files) return [{ frameId: 0, result: undefined }];
      return [
        {
          frameId: 0,
          result: {
            kind: 'blocks',
            sourceType: 'article',
            title: 'Course Shell',
            url: 'https://rise.articulate.com/share/lesson',
            blocks: [{ kind: 'h1', headingLevel: 1, text: 'Course Shell' }],
          },
        },
      ];
    };
    const sparseShellSnap = await sw.handleMessage({
      target: 'background',
      type: 'CMD_EXTRACT_ACTIVE_TAB',
      mode: 'auto',
    });
    assert.ok(sparseShellSnap.ok && 'snapshot' in sparseShellSnap);
    assert.equal(executeTargets.length, 4);
    assert.equal(executeTargets[0].allFrames, undefined);
    assert.equal(executeTargets[2].allFrames, true);
    assert.equal(executeTargets[3].allFrames, true);
    assert.equal(
      sparseShellSnap.snapshot.document?.blocks[0].text,
      'Key takeaway',
    );
    assert.deepEqual(insertCssTargets[0], { tabId: 91, frameIds: [5] });
    const subframeHighlight = sentTabMessages.find(
      (m) => m.msg.target === 'content' && m.msg.type === 'CR_HIGHLIGHT_CHUNK',
    );
    assert.deepEqual(subframeHighlight?.options, { frameId: 5 });

    // 3. Cross-origin subframe selection fallback (frameId > 0 + Cannot access) surfaces ACTIVE_TAB_REQUIRED notice
    executeHandler = async () => {
      throw new Error('Cannot access contents of url "https://cross-origin.example/frame"');
    };
    const crossOriginSubframeSel = await sw.handleContextMenuClicked(
      {
        menuItemId: MENU_ID_READ_SELECTION,
        selectionText: 'Cross-origin embedded frame selection text.',
        frameId: 8,
      },
      {
        id: 91,
        windowId: 3,
        url: 'https://rise.articulate.com/share/lesson',
        title: 'Course Shell',
      },
    );
    assert.equal(crossOriginSubframeSel.extractionError, null);
    assert.equal(
      crossOriginSubframeSel.extractionNotice?.code,
      'ACTIVE_TAB_REQUIRED',
    );
    assert.match(
      crossOriginSubframeSel.extractionNotice?.message ?? '',
      /cross-origin embedded frame/i,
    );
    assert.equal(
      crossOriginSubframeSel.document?.chunks[0].text,
      'Cross-origin embedded frame selection text.',
    );

    // Top-frame (frameId === 0) ACTIVE_TAB_REQUIRED selection fallback keeps extractionNotice null
    const topFrameSel = await sw.handleContextMenuClicked(
      {
        menuItemId: MENU_ID_READ_SELECTION,
        selectionText: 'Top frame fallback selection.',
        frameId: 0,
      },
      {
        id: 91,
        windowId: 3,
        url: 'https://rise.articulate.com/share/lesson',
        title: 'Course Shell',
      },
    );
    assert.equal(topFrameSel.extractionError, null);
    assert.equal(topFrameSel.extractionNotice, null);

    await sw.handleMessage({ target: 'background', type: 'CMD_STOP' });
  });

  it('handles skills.google MENU_ID_READ_SELECTION, cross-origin subframe / allFrames fallbacks, MENU_ID_READ_PAGE fallback, openSidePanelSync tabId fallback, and outer try/catch UNKNOWN error', async () => {
    const skillsUrl =
      'https://www.skills.google/paths/4525/course_templates/1504/documents/689381';
    const settingsStorage = createMockStorageArea();
    const sessionStorage = createMockStorageArea();
    const offscreen = createEngineOffscreenAdapter();

    const executeTargets: Array<{
      tabId: number;
      allFrames?: boolean;
      frameIds?: number[];
      isFile?: boolean;
    }> = [];
    const openedPanels: Array<{ windowId?: number; tabId?: number }> = [];
    let shouldFailLoadDoc = false;
    let executeHandler: (inj: {
      target: { tabId: number; allFrames?: boolean; frameIds?: number[] };
      files?: string[];
    }) => Promise<Array<{ frameId?: number; result?: unknown }>> = async () => [];
    let noActiveTab = false;
    let currentTab: TabLike = {
      id: 201,
      windowId: 31,
      url: skillsUrl,
      title: 'Authentication and authorization for AI Agents',
    };

    const sw = createServiceWorkerController({
      settingsStore: createSettingsStore(settingsStorage),
      sessionStorage,
      sidePanel: {
        async open(opts) {
          openedPanels.push(opts);
        },
      },
      tabs: {
        query: async () => (noActiveTab ? [] : [currentTab]),
      },
      scripting: {
        executeScript: async (inj) => {
          executeTargets.push({ ...inj.target, isFile: Boolean(inj.files) });
          return executeHandler(inj) as never;
        },
        insertCSS: async () => {},
        removeCSS: async () => {},
      },
      offscreen: { createDocument: async () => {}, hasDocument: async () => true },
      runtime: {
        getContexts: async () => [{ contextType: 'OFFSCREEN_DOCUMENT' }],
      },
      detectLanguage: async () => ({
        isReliable: true,
        languages: [{ language: 'en', percentage: 99 }],
      }),
      sendOffscreenMessage: async (msg) => {
        if (shouldFailLoadDoc && msg.type === 'OFFSCREEN_LOAD_DOC') {
          throw new Error('Synthetic offscreen load failure');
        }
        return offscreen.handleMessage(msg);
      },
      broadcastMessage: async () => {},
    });

    // 1. MENU_ID_READ_SELECTION on skills.google with selectionText (frameId: 0 and frameId > 0, Cannot access & ExtensionsSettings)
    const selectionText =
      'Imagine your AI Agent is a new employee. What tools do they need?';
    for (const scenario of [
      {
        frameId: 0,
        errMsg: 'Cannot access contents of url "https://www.skills.google/..."',
        expectedNoticeCode: undefined,
      },
      {
        frameId: 14,
        errMsg: 'Cannot access contents of url "https://cross.skills.example/frame"',
        expectedNoticeCode: 'ACTIVE_TAB_REQUIRED',
      },
      {
        frameId: 0,
        errMsg: 'This page cannot be scripted due to an ExtensionsSettings policy.',
        expectedNoticeCode: 'CORP_POLICY_BLOCKED',
      },
      {
        frameId: 14,
        errMsg: 'This page cannot be scripted due to an ExtensionsSettings policy.',
        expectedNoticeCode: 'CORP_POLICY_BLOCKED',
      },
    ]) {
      executeHandler = async () => {
        throw new Error(scenario.errMsg);
      };
      const snap = await sw.handleContextMenuClicked(
        {
          menuItemId: MENU_ID_READ_SELECTION,
          selectionText,
          frameId: scenario.frameId,
        },
        currentTab,
      );
      assert.equal(snap.extractionError, null);
      assert.equal(snap.document?.sourceType, 'selection');
      assert.match(
        snap.document?.chunks.map((c) => c.text).join(' ') ?? '',
        /Imagine your AI Agent is a new employee\./,
      );
      if (scenario.expectedNoticeCode) {
        assert.equal(snap.extractionNotice?.code, scenario.expectedNoticeCode);
      } else {
        assert.equal(snap.extractionNotice, null);
      }
    }

    // 2. MENU_ID_READ_SELECTION with frameId > 0 permission error when main frame returns EMPTY_CONTENT or !payload
    for (const mainFrameResult of ['EMPTY_CONTENT', 'EMPTY_ARRAY'] as const) {
      executeTargets.length = 0;
      executeHandler = async (inj) => {
        if (inj.target.frameIds?.includes(22)) {
          throw new Error(
            'Cannot access contents of url "https://cross-origin.example/widget"',
          );
        }
        if (inj.files) {
          return [{ frameId: 0, result: undefined }];
        }
        if (mainFrameResult === 'EMPTY_ARRAY') {
          return [];
        }
        return [
          {
            frameId: 0,
            result: {
              kind: 'error',
              errorCode: 'EMPTY_CONTENT',
              message: 'No readable text is currently selected on this page.',
            },
          },
        ];
      };

      // 2a. With selectionText -> succeeds and preserves ACTIVE_TAB_REQUIRED notice
      const withTextSnap = await sw.handleContextMenuClicked(
        {
          menuItemId: MENU_ID_READ_SELECTION,
          selectionText: 'Cross-origin widget selection text.',
          frameId: 22,
        },
        currentTab,
      );
      assert.equal(withTextSnap.extractionError, null);
      assert.equal(withTextSnap.document?.sourceType, 'selection');
      assert.equal(withTextSnap.extractionNotice?.code, 'ACTIVE_TAB_REQUIRED');
      assert.equal(executeTargets[0].frameIds?.[0], 22);
      assert.equal(executeTargets.at(-1)?.frameIds, undefined);

      // 2b. Without selectionText -> publishes recorded ACTIVE_TAB_REQUIRED instead of EMPTY_CONTENT
      const withoutTextSnap = await sw.handleContextMenuClicked(
        {
          menuItemId: MENU_ID_READ_SELECTION,
          frameId: 22,
        },
        currentTab,
      );
      assert.equal(withoutTextSnap.extractionError?.code, 'ACTIVE_TAB_REQUIRED');
    }

    // 3. allFrames: true permission error with tabUrl !== undefined falls back to { tabId }; tabUrl === undefined fails immediately
    executeTargets.length = 0;
    executeHandler = async (inj) => {
      if (inj.target.allFrames) {
        throw new Error('Cannot access contents of restricted subframe.');
      }
      if (inj.files) return [{ frameId: 0, result: undefined }];
      return [
        {
          frameId: 0,
          result: {
            kind: 'blocks',
            sourceType: 'selection',
            title: 'Main Frame',
            url: skillsUrl,
            blocks: [{ kind: 'p', text: 'Main frame selection rescued after allFrames error.' }],
          },
        },
      ];
    };
    const allFramesOkRes = await sw.handleMessage({
      target: 'background',
      type: 'CMD_EXTRACT_ACTIVE_TAB',
      mode: 'selection',
    });
    assert.ok(allFramesOkRes.ok && 'snapshot' in allFramesOkRes);
    assert.equal(allFramesOkRes.snapshot.extractionError, null);
    assert.equal(allFramesOkRes.snapshot.document?.sourceType, 'selection');
    assert.equal(executeTargets[0].allFrames, true);
    assert.equal(executeTargets.at(-1)?.allFrames, undefined);

    // 3b. allFrames: true permission error + EMPTY_CONTENT on main frame + no selectionText -> publishes recorded ACTIVE_TAB_REQUIRED
    executeHandler = async (inj) => {
      if (inj.target.allFrames) {
        throw new Error('Cannot access contents of restricted subframe.');
      }
      if (inj.files) return [{ frameId: 0, result: undefined }];
      return [
        {
          frameId: 0,
          result: {
            kind: 'error',
            errorCode: 'EMPTY_CONTENT',
            message: 'No readable text is currently selected on this page.',
          },
        },
      ];
    };
    const allFramesPermErrRes = await sw.handleMessage({
      target: 'background',
      type: 'CMD_EXTRACT_ACTIVE_TAB',
      mode: 'selection',
    });
    assert.ok(allFramesPermErrRes.ok && 'snapshot' in allFramesPermErrRes);
    assert.equal(
      allFramesPermErrRes.snapshot.extractionError?.code,
      'ACTIVE_TAB_REQUIRED',
    );

    // 3c. tabUrl === undefined still fails on first call (executeTargets.length === 1)
    executeTargets.length = 0;
    currentTab = { id: 202, windowId: 31, url: undefined };
    executeHandler = async () => {
      throw new Error('Cannot access contents of the page.');
    };
    const undefinedUrlSelRes = await sw.handleMessage({
      target: 'background',
      type: 'CMD_EXTRACT_ACTIVE_TAB',
      mode: 'selection',
    });
    assert.equal(executeTargets.length, 1);
    assert.ok(undefinedUrlSelRes.ok && 'snapshot' in undefinedUrlSelRes);
    assert.equal(
      undefinedUrlSelRes.snapshot.extractionError?.code,
      'ACTIVE_TAB_REQUIRED',
    );

    // 4. MENU_ID_READ_PAGE with frameId > 0 cross-origin permission error when tabUrl !== undefined falls back to { tabId }
    currentTab = {
      id: 201,
      windowId: 31,
      url: skillsUrl,
      title: 'Authentication and authorization for AI Agents',
    };
    executeTargets.length = 0;
    executeHandler = async (inj) => {
      if (inj.target.frameIds?.includes(45)) {
        throw new Error(
          'Cannot access contents of url "https://cross-origin.example/embed"',
        );
      }
      if (inj.files) return [{ frameId: 0, result: undefined }];
      return [
        {
          frameId: 0,
          result: {
            kind: 'blocks',
            sourceType: 'article',
            title: 'Authentication and authorization for AI Agents',
            url: skillsUrl,
            blocks: [
              { kind: 'h1', headingLevel: 1, text: 'Authentication and authorization for AI Agents' },
              { kind: 'p', text: 'Imagine your AI Agent is a new employee. Top-frame content fell back cleanly.' },
            ],
          },
        },
      ];
    };
    const readPageFallbackSnap = await sw.handleContextMenuClicked(
      { menuItemId: MENU_ID_READ_PAGE, frameId: 45 },
      currentTab,
    );
    assert.equal(readPageFallbackSnap.extractionError, null);
    assert.equal(readPageFallbackSnap.document?.sourceType, 'article');
    assert.match(
      readPageFallbackSnap.document?.chunks.map((c) => c.text).join(' ') ?? '',
      /Top-frame content fell back cleanly\./,
    );
    assert.equal(executeTargets[0].frameIds?.[0], 45);
    assert.equal(executeTargets.at(-1)?.frameIds, undefined);

    // 5a. openSidePanelSync handles missing windowId, invalid windowId (-1), valid windowId (2), and empty tab ({})
    openedPanels.length = 0;
    await sw.handleActionClicked({ id: 303, url: skillsUrl, title: 'No Window Tab' });
    await sw.handleActionClicked({ windowId: -1, id: 304, url: skillsUrl, title: 'Invalid Window Tab' });
    await sw.handleActionClicked({ windowId: 2, id: 305, url: skillsUrl, title: 'Valid Window Tab' });
    await sw.handleActionClicked({});
    assert.deepEqual(openedPanels, [{ tabId: 303 }, { tabId: 304 }, { windowId: 2 }]);

    // 5b. Unhandled buildAndLoadFromBlocks / loadDocumentAndPlay error resets isExtracting=false and publishes UNKNOWN, and queue remains usable
    shouldFailLoadDoc = true;
    const unknownErrSnap = await sw.handleContextMenuClicked(
      { menuItemId: MENU_ID_READ_PAGE },
      currentTab,
    );
    assert.equal(unknownErrSnap.isExtracting, false);
    assert.equal(unknownErrSnap.extractionError?.code, 'UNKNOWN');
    assert.match(
      unknownErrSnap.extractionError?.message ?? '',
      /Synthetic offscreen load failure/,
    );
    shouldFailLoadDoc = false;

    const recoveredSnap = await sw.handleContextMenuClicked(
      { menuItemId: MENU_ID_READ_PAGE },
      currentTab,
    );
    assert.equal(recoveredSnap.isExtracting, false);
    assert.equal(recoveredSnap.extractionError, null);
    assert.equal(recoveredSnap.document?.sourceType, 'article');

    // 5c. MENU_ID_READ_SELECTION handles whitespace-only vs non-empty selectionText with missing tab / tab.id === undefined
    noActiveTab = true;
    executeHandler = async () => {
      throw new Error('Unexpected executeScript');
    };
    const whitespaceMissingTabSnap = await sw.handleContextMenuClicked(
      { menuItemId: MENU_ID_READ_SELECTION, selectionText: '   \n\t  ' },
      undefined,
    );
    assert.equal(whitespaceMissingTabSnap.extractionError?.code, 'NO_ACTIVE_TAB');

    const whitespaceUndefinedTabIdSnap = await sw.handleContextMenuClicked(
      { menuItemId: MENU_ID_READ_SELECTION, selectionText: '   \t  ' },
      { url: skillsUrl, title: 'Skills' },
    );
    assert.equal(whitespaceUndefinedTabIdSnap.extractionError?.code, 'NO_ACTIVE_TAB');

    const nonEmptyMissingTabSnap = await sw.handleContextMenuClicked(
      { menuItemId: MENU_ID_READ_SELECTION, selectionText: '  Recovered selection text.  ' },
      undefined,
    );
    assert.equal(nonEmptyMissingTabSnap.extractionError, null);
    assert.equal(nonEmptyMissingTabSnap.document?.sourceType, 'selection');
    noActiveTab = false;

    // 5d. MENU_ID_READ_PAGE on cross-origin frameId > 0 falls back through sparse main frame to rich same-origin subframe
    executeHandler = async (inj) => {
      if (inj.target.frameIds?.includes(55)) {
        throw new Error('Cannot access contents of url "https://cross-origin.example/widget"');
      }
      if (inj.files) {
        return inj.target.allFrames ? [{ frameId: 0 }, { frameId: 4 }] : [{ frameId: 0 }];
      }
      if (inj.target.allFrames) {
        return [
          {
            frameId: 0,
            result: {
              kind: 'blocks',
              sourceType: 'article',
              title: 'Shell',
              url: skillsUrl,
              blocks: [{ kind: 'h1', headingLevel: 1, text: 'Shell' }],
            },
          },
          {
            frameId: 4,
            result: {
              kind: 'blocks',
              sourceType: 'article',
              title: 'Rich Subframe',
              url: `${skillsUrl}/embed`,
              blocks: [
                { kind: 'h2', headingLevel: 2, text: 'Embedded Module' },
                { kind: 'p', text: 'R'.repeat(240) },
              ],
            },
          },
        ];
      }
      return [
        {
          frameId: 0,
          result: {
            kind: 'blocks',
            sourceType: 'article',
            title: 'Shell',
            url: skillsUrl,
            blocks: [{ kind: 'h1', headingLevel: 1, text: 'Shell' }],
          },
        },
      ];
    };
    const crossToRichSubframeSnap = await sw.handleContextMenuClicked(
      { menuItemId: MENU_ID_READ_PAGE, frameId: 55 },
      currentTab,
    );
    assert.equal(crossToRichSubframeSnap.extractionError, null);
    assert.equal(crossToRichSubframeSnap.document?.blocks[0].text, 'Embedded Module');

    await sw.handleMessage({ target: 'background', type: 'CMD_STOP' });
  });

  it('routes accessible frameId > 0 selection without notice, guards stale main-frame fallback via selectionText overlap, rescues EMPTY_CONTENT via allFrames, and clears notice on DOM success', async () => {
    const skillsUrl = 'https://www.skills.google/paths/4525/course_templates/1504/documents/689350';
    const settingsStorage = createMockStorageArea();
    const sessionStorage = createMockStorageArea();
    const offscreen = createEngineOffscreenAdapter();

    const executeTargets: Array<{
      tabId: number;
      allFrames?: boolean;
      frameIds?: number[];
      isFile?: boolean;
    }> = [];
    const insertCssTargets: Array<{ tabId: number; frameIds?: number[] }> = [];
    const sentTabMessages: Array<{
      tabId: number;
      msg: RuntimeMessage;
      options?: { frameId?: number };
    }> = [];

    let executeHandler: (inj: {
      target: { tabId: number; allFrames?: boolean; frameIds?: number[] };
      files?: string[];
    }) => Promise<Array<{ frameId?: number; result?: unknown }>> = async () => [];

    const currentTab: TabLike = {
      id: 401,
      windowId: 19,
      url: skillsUrl,
      title: 'Introduction to AI Agents',
    };

    const sw = createServiceWorkerController({
      settingsStore: createSettingsStore(settingsStorage),
      sessionStorage,
      tabs: {
        query: async () => [currentTab],
        sendMessage: async (tabId, message, options) => {
          sentTabMessages.push({
            tabId,
            msg: message as RuntimeMessage,
            ...(options !== undefined ? { options } : {}),
          });
          return { ok: true };
        },
      },
      scripting: {
        executeScript: async (inj) => {
          executeTargets.push({ ...inj.target, isFile: Boolean(inj.files) });
          return executeHandler(inj) as never;
        },
        insertCSS: async (inj) => {
          insertCssTargets.push(inj.target);
        },
        removeCSS: async () => {},
      },
      offscreen: { createDocument: async () => {}, hasDocument: async () => true },
      runtime: {
        getContexts: async () => [{ contextType: 'OFFSCREEN_DOCUMENT' }],
      },
      detectLanguage: async () => ({
        isReliable: true,
        languages: [{ language: 'en', percentage: 99 }],
      }),
      sendOffscreenMessage: offscreen.handleMessage,
      broadcastMessage: async () => {},
    });

    // 1. Accessible frameId > 0 selection reading + highlight routing without cross-origin notice
    executeTargets.length = 0;
    insertCssTargets.length = 0;
    sentTabMessages.length = 0;
    executeHandler = async (inj) => {
      if (inj.files) return [{ frameId: 19, result: undefined }];
      return [
        {
          frameId: 19,
          result: {
            kind: 'blocks',
            sourceType: 'selection',
            title: 'Embedded Lesson',
            url: `${skillsUrl}/embed`,
            blocks: [
              { kind: 'h1', headingLevel: 1, text: 'Introduction to AI Agents' },
              { kind: 'p', text: 'An AI agent uses reasoning and tools to complete tasks.' },
            ],
          },
        },
      ];
    };
    const accessibleFrameSnap = await sw.handleContextMenuClicked(
      {
        menuItemId: MENU_ID_READ_SELECTION,
        selectionText: 'Introduction to AI Agents An AI agent uses reasoning and tools to complete tasks.',
        frameId: 19,
      },
      currentTab,
    );
    assert.equal(accessibleFrameSnap.extractionError, null);
    assert.equal(accessibleFrameSnap.extractionNotice, null);
    assert.deepEqual(
      accessibleFrameSnap.document?.blocks.map((b) => b.kind),
      ['h1', 'p'],
    );
    assert.deepEqual(insertCssTargets[0], { tabId: 401, frameIds: [19] });
    assert.deepEqual(
      sentTabMessages.find((m) => m.msg.type === 'CR_HIGHLIGHT_CHUNK')?.options,
      { frameId: 19 },
    );

    // 2. frameId > 0 permission error ignores stale mismatched main-frame selection (short <24 chars & longer >=24 chars)
    for (const [selText, staleMainText] of [
      ['Key takeaway', 'Completely unrelated text'],
      [
        'Imagine your AI Agent is a new employee with scoped access.',
        'Stale leftover selection from the main page header navigation.',
      ],
    ] as const) {
      executeHandler = async (inj) => {
        if (inj.target.frameIds?.includes(22)) {
          throw new Error('Cannot access contents of url "https://cross.example/frame"');
        }
        if (inj.files) return [{ frameId: 0, result: undefined }];
        return [
          {
            frameId: 0,
            result: {
              kind: 'blocks',
              sourceType: 'selection',
              title: 'Main Frame',
              url: skillsUrl,
              blocks: [{ kind: 'p', text: staleMainText }],
            },
          },
        ];
      };
      const guardedSnap = await sw.handleContextMenuClicked(
        {
          menuItemId: MENU_ID_READ_SELECTION,
          selectionText: selText,
          frameId: 22,
        },
        currentTab,
      );
      assert.equal(guardedSnap.extractionError, null);
      assert.equal(guardedSnap.extractionNotice?.code, 'ACTIVE_TAB_REQUIRED');
      const spoken = guardedSnap.document?.chunks.map((c) => c.text).join(' ') ?? '';
      assert.ok(spoken.includes(selText), `Expected fallback to speak "${selText}", got "${spoken}"`);
      assert.equal(spoken.includes(staleMainText), false);
    }

    // 3. Initial frameId returns EMPTY_CONTENT -> allFrames: true rescues matching accessible subframe with notice === null
    insertCssTargets.length = 0;
    sentTabMessages.length = 0;
    executeHandler = async (inj) => {
      if (inj.target.frameIds?.includes(0)) {
        if (inj.files) return [{ frameId: 0, result: undefined }];
        return [
          {
            frameId: 0,
            result: {
              kind: 'error',
              errorCode: 'EMPTY_CONTENT',
              message: 'No readable text is currently selected in the main page.',
            },
          },
        ];
      }
      if (inj.target.allFrames) {
        if (inj.files) return [{ frameId: 0 }, { frameId: 8 }];
        return [
          {
            frameId: 0,
            result: { kind: 'error', errorCode: 'EMPTY_CONTENT', message: 'Empty' },
          },
          {
            frameId: 8,
            result: {
              kind: 'blocks',
              sourceType: 'selection',
              title: 'Subframe',
              url: `${skillsUrl}/subframe`,
              blocks: [
                { kind: 'h2', headingLevel: 2, text: 'Defining AI Agents' },
                { kind: 'p', text: 'Agents perceive their environment and take actions.' },
              ],
            },
          },
        ];
      }
      return [];
    };
    const rescuedSnap = await sw.handleContextMenuClicked(
      {
        menuItemId: MENU_ID_READ_SELECTION,
        selectionText: 'Defining AI Agents Agents perceive their environment and take actions.',
        frameId: 0,
      },
      currentTab,
    );
    assert.equal(rescuedSnap.extractionError, null);
    assert.equal(rescuedSnap.extractionNotice, null);
    assert.deepEqual(
      rescuedSnap.document?.blocks.map((b) => b.kind),
      ['h2', 'p'],
    );
    assert.deepEqual(insertCssTargets[0], { tabId: 401, frameIds: [8] });
    assert.deepEqual(
      sentTabMessages.find((m) => m.msg.type === 'CR_HIGHLIGHT_CHUNK')?.options,
      { frameId: 8 },
    );

    // 4. Sidebar "Selection" (CMD_EXTRACT_ACTIVE_TAB): allFrames permission error falling back to main frame blocks MUST keep extractionNotice === null
    executeHandler = async (inj) => {
      if (inj.target.allFrames) {
        throw new Error('Cannot access contents of restricted subframe.');
      }
      if (inj.files) return [{ frameId: 0, result: undefined }];
      return [
        {
          frameId: 0,
          result: {
            kind: 'blocks',
            sourceType: 'selection',
            title: 'Main Frame',
            url: skillsUrl,
            blocks: [
              { kind: 'h1', headingLevel: 1, text: 'Introduction to AI Agents' },
              { kind: 'p', text: 'Main frame selection succeeded cleanly.' },
            ],
          },
        },
      ];
    };
    const sidebarRescuedRes = await sw.handleMessage({
      target: 'background',
      type: 'CMD_EXTRACT_ACTIVE_TAB',
      mode: 'selection',
    });
    assert.ok(sidebarRescuedRes.ok && 'snapshot' in sidebarRescuedRes);
    assert.equal(sidebarRescuedRes.snapshot.extractionError, null);
    assert.equal(sidebarRescuedRes.snapshot.extractionNotice ?? null, null);
    assert.equal(sidebarRescuedRes.snapshot.document?.sourceType, 'selection');

    // 5. selectWinningFrameResult prefers EMPTY_CONTENT over subframe UNKNOWN registration failure
    executeHandler = async (inj) => {
      if (inj.files) return [{ frameId: 0 }, { frameId: 11 }];
      return [
        {
          frameId: 11,
          result: {
            kind: 'error',
            errorCode: 'UNKNOWN',
            message: 'Content extractor failed to register.',
          },
        },
        {
          frameId: 0,
          result: {
            kind: 'error',
            errorCode: 'EMPTY_CONTENT',
            message: 'No readable text is currently selected in the main page.',
          },
        },
      ];
    };
    const emptyOverUnknownRes = await sw.handleMessage({
      target: 'background',
      type: 'CMD_EXTRACT_ACTIVE_TAB',
      mode: 'selection',
    });
    assert.ok(emptyOverUnknownRes.ok && 'snapshot' in emptyOverUnknownRes);
    assert.equal(emptyOverUnknownRes.snapshot.extractionError?.code, 'EMPTY_CONTENT');

    await sw.handleMessage({ target: 'background', type: 'CMD_STOP' });
  });
});

describe('Voice Alias Matching & Base Override Clearing (ui-state.ts)', () => {
  it('matches macrolanguage and ISO aliases (zh/cmn, zh-HK/yue, no/nb, tl/fil, iw/he) without mixing Cantonese and Mandarin', () => {
    assert.equal(doesVoiceMatchLanguage('cmn-CN', 'zh-CN'), true);
    assert.equal(doesVoiceMatchLanguage('cmn-Hans-CN', 'zh'), true);
    assert.equal(doesVoiceMatchLanguage('yue-HK', 'zh-HK'), true);
    assert.equal(doesVoiceMatchLanguage('cmn-CN', 'zh-HK'), false);
    assert.equal(doesVoiceMatchLanguage('yue-HK', 'zh-CN'), false);
    assert.equal(doesVoiceMatchLanguage('nb-NO', 'no'), true);
    assert.equal(doesVoiceMatchLanguage('fil-PH', 'tl-PH'), true);
    assert.equal(doesVoiceMatchLanguage('he-IL', 'iw'), true);
    assert.equal(doesVoiceMatchLanguage('mul', 'sw-KE'), true);
    assert.equal(doesVoiceMatchLanguage('fr-FR', 'de-DE'), false);
  });

  it('clears base fallback override when reverting regional tag to Automatic and preserves base when exact override is cleared', () => {
    // Base fallback only -> reverting 'en-US' to Automatic clears 'en'
    const baseOnly = { en: 'en-US-Wavenet-D', 'fr-FR': 'fr-FR-Neural2-A' };
    assert.equal(
      resolveDisplayedVoiceOverride(baseOnly, 'en-US'),
      'en-US-Wavenet-D',
    );
    const clearedBase = clearVoiceOverrideForLanguage(
      baseOnly,
      'en-US',
      'automatic',
    );
    assert.deepEqual(clearedBase, { 'fr-FR': 'fr-FR-Neural2-A' });

    // Alias key ('cmn-CN' when viewing 'zh-CN') -> clears 'cmn-CN'
    const aliasPref = { 'cmn-CN': 'cmn-CN-Neural2-A' };
    assert.equal(
      resolveDisplayedVoiceOverride(aliasPref, 'zh-CN'),
      'cmn-CN-Neural2-A',
    );
    assert.deepEqual(
      clearVoiceOverrideForLanguage(aliasPref, 'zh-CN', 'automatic'),
      {},
    );

    // Exact + base both set -> Automatic removes exact first; Reset removes both
    const both = { 'en-GB': 'en-GB-Neural2-A', en: 'en-US-Wavenet-D' };
    assert.deepEqual(
      clearVoiceOverrideForLanguage(both, 'en-GB', 'automatic'),
      { en: 'en-US-Wavenet-D' },
    );
    assert.deepEqual(clearVoiceOverrideForLanguage(both, 'en-GB', 'reset'), {});
  });
});

describe('Side Panel DOM Integration (sidepanel.html + dist/sidepanel/sidepanel.js)', () => {
  it('renders XSS-safe semantic blocks, active chunk highlights, click-to-jump, theme persistence, and shortcuts', async () => {
    const srcSidepanelPath = path.join(
      ROOT_DIR,
      'src',
      'sidepanel',
      'sidepanel.ts',
    );
    const srcUiStatePath = path.join(
      ROOT_DIR,
      'src',
      'sidepanel',
      'ui-state.ts',
    );
    const distSidepanelPath = path.join(
      ROOT_DIR,
      'dist',
      'sidepanel',
      'sidepanel.js',
    );
    if (
      !fs.existsSync(distSidepanelPath) ||
      fs.statSync(srcSidepanelPath).mtimeMs >
        fs.statSync(distSidepanelPath).mtimeMs ||
      fs.statSync(srcUiStatePath).mtimeMs >
        fs.statSync(distSidepanelPath).mtimeMs
    ) {
      await buildExtension();
    }

    const htmlPath = path.join(ROOT_DIR, 'src', 'sidepanel', 'sidepanel.html');
    const html = fs.readFileSync(htmlPath, 'utf8');
    const dom = new JSDOM(html, {
      url: 'chrome-extension://test-ext/sidepanel/sidepanel.html',
    });

    const xssDoc = buildDocumentModel({
      docId: 'doc_xss_dom',
      title: 'Title <script>alert(1)</script>',
      url: 'https://example.com/xss',
      sourceType: 'article',
      primaryLanguage: {
        language: 'en-US',
        baseLanguage: 'en',
        source: 'chrome-i18n',
        confidence: 99,
        isReliable: true,
      },
      blocks: [
        { kind: 'h1', headingLevel: 1, text: 'Heading <img src=x onerror=alert(1)>' },
        { kind: 'p', text: 'First safe sentence. Second safe sentence.' },
        { kind: 'li', listIndex: 1, isListEnd: true, text: 'List item bullet.' },
      ],
    });

    const storage = createMockStorageArea({
      chrome_reader_settings_v1: {
        ...DEFAULT_SETTINGS,
        theme: 'light',
        voicePreferences: { en: 'en-US-Local-Base' },
      },
    });
    const sentCommands: Array<{ type: string; [key: string]: unknown }> = [];
    const runtimeListeners: Array<(msg: unknown) => void> = [];

    const prevGlobals: Record<string, unknown> = {
      window: (globalThis as Record<string, unknown>).window,
      document: (globalThis as Record<string, unknown>).document,
      HTMLElement: (globalThis as Record<string, unknown>).HTMLElement,
      DOMMatrix: (globalThis as Record<string, unknown>).DOMMatrix,
      chrome: (globalThis as Record<string, unknown>).chrome,
    };

    try {
      (globalThis as Record<string, unknown>).DOMMatrix = class {};
      (globalThis as Record<string, unknown>).window = dom.window;
      (globalThis as Record<string, unknown>).document = dom.window.document;
      (globalThis as Record<string, unknown>).HTMLElement = dom.window.HTMLElement;
      (globalThis as Record<string, unknown>).chrome = {
        storage: {
          local: storage,
          onChanged: {
            addListener: () => {},
          },
        },
        i18n: {
          detectLanguage: async () => ({
            isReliable: true,
            languages: [{ language: 'en', percentage: 99 }],
          }),
        },
        windows: {
          getCurrent: async () => ({ id: 77 }),
        },
        runtime: {
          getURL: (rel: string) => `chrome-extension://test-ext/${rel}`,
          onMessage: {
            addListener: (fn: (msg: unknown) => void) => {
              runtimeListeners.push(fn);
            },
          },
          sendMessage: async (msg: { type: string; [key: string]: unknown }) => {
            sentCommands.push(msg);
            if (msg.type === 'CMD_GET_SNAPSHOT') {
              return {
                ok: true,
                snapshot: {
                  document: xssDoc,
                  playback: {
                    docId: xssDoc.docId,
                    status: 'playing',
                    activeEngine: 'web-speech',
                    currentChunkIndex: 1,
                    totalChunks: xssDoc.chunks.length,
                    currentBlockId: 'blk_1',
                    currentChunkLang: 'en-US',
                    currentVoiceId: 'en-US-Local-Base',
                    speed: 1.0,
                    progressPercent: 25,
                    elapsedMs: 1000,
                    remainingMs: 3000,
                    errorMessage: null,
                  },
                  isExtracting: false,
                  extractionError: null,
                },
              };
            }
            if (msg.type === 'CMD_UPDATE_SETTINGS') {
              const store = createSettingsStore(storage);
              const updated = await store.update(
                msg.settings as Record<string, unknown>,
              );
              return { ok: true, settings: updated };
            }
            if (msg.type === 'CMD_LIST_VOICES') {
              return {
                ok: true,
                voices: [
                  {
                    id: 'en-US-Local-Base',
                    name: 'English Base',
                    lang: 'en-US',
                    engine: 'web-speech',
                    qualityScore: 60,
                    supportsSsmlProsody: false,
                    supportsSsmlEmphasis: false,
                  },
                  {
                    id: 'cmn-CN-Local',
                    name: 'Mandarin Local',
                    lang: 'cmn-CN',
                    engine: 'web-speech',
                    qualityScore: 60,
                    supportsSsmlProsody: false,
                    supportsSsmlEmphasis: false,
                  },
                ],
              };
            }
            return { ok: true, state: {} };
          },
        },
      };

      const mod = (await import(`${distSidepanelPath}?test=${Date.now()}`)) as {
        createSidePanelController?: () => { init: () => Promise<void> };
      };
      if (mod.createSidePanelController) {
        // Note: auto-init ran on import because #app existed in dom.window.document!
        await new Promise((r) => setTimeout(r, 30));
      }

      const doc = dom.window.document;
      const readerBlocks = doc.getElementById('reader-blocks')!;
      // XSS check: zero injected <img> or <script> inside rendered content
      assert.equal(readerBlocks.querySelectorAll('img, script').length, 0);
      assert.match(
        readerBlocks.textContent ?? '',
        /<img src=x onerror=alert\(1\)>/,
      );

      // Active block & chunk highlighting synced to chunk index 1 / blk_1
      const activeBlock = readerBlocks.querySelector('[data-active-block="true"]');
      assert.equal(activeBlock?.getAttribute('data-block-id'), 'blk_1');
      const activeChunk = readerBlocks.querySelector('.cr-chunk.is-active');
      assert.equal(activeChunk?.getAttribute('data-chunk-index'), '1');

      // Click paragraph blk_2 -> sends CMD_JUMP_TO_BLOCK
      const liBlock = readerBlocks.querySelector('[data-block-id="blk_2"]') as HTMLElement;
      assert.ok(liBlock);
      liBlock.click();
      assert.ok(
        sentCommands.some(
          (c) => c.type === 'CMD_JUMP_TO_BLOCK' && c.blockId === 'blk_2',
        ),
      );

      // Toggle Theme button -> flips data-theme to dark and sends CMD_UPDATE_SETTINGS
      doc.getElementById('btn-toggle-theme')!.click();
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(doc.documentElement.dataset.theme, 'dark');
      assert.ok(
        sentCommands.some(
          (c) =>
            c.type === 'CMD_UPDATE_SETTINGS' &&
            (c.settings as { theme?: string }).theme === 'dark',
        ),
      );

      // Paste text -> builds DocumentModel and dispatches CMD_LOAD_DOCUMENT
      const pasteArea = doc.getElementById('paste-textarea') as HTMLTextAreaElement;
      pasteArea.value = '# Pasted Heading\n\nParagraph read cleanly.';
      doc.getElementById('btn-read-pasted')!.click();
      await new Promise((r) => setTimeout(r, 20));
      assert.ok(sentCommands.some((c) => c.type === 'CMD_LOAD_DOCUMENT'));

      // Keyboard shortcut: Space on focused <button> does NOT trigger CMD_PAUSE, ArrowRight triggers CMD_NEXT_SENTENCE
      const cmdCountBefore = sentCommands.length;
      const stopBtn = doc.getElementById('btn-stop')!;
      stopBtn.dispatchEvent(
        new dom.window.KeyboardEvent('keydown', {
          key: ' ',
          code: 'Space',
          bubbles: true,
        }),
      );
      assert.equal(sentCommands.length, cmdCountBefore);

      doc.body.dispatchEvent(
        new dom.window.KeyboardEvent('keydown', {
          key: 'ArrowRight',
          bubbles: true,
        }),
      );
      assert.equal(sentCommands.at(-1)?.type, 'CMD_NEXT_SENTENCE');

      // Broadcast update syncs active chunk highlight to chunk 3
      for (const listener of runtimeListeners) {
        listener({
          target: 'broadcast',
          type: 'EVT_PLAYBACK_STATE',
          playback: {
            docId: xssDoc.docId,
            status: 'playing',
            activeEngine: 'web-speech',
            currentChunkIndex: 3,
            totalChunks: xssDoc.chunks.length,
            currentBlockId: 'blk_2',
            currentChunkLang: 'en-US',
            currentVoiceId: 'en-US-Local-Base',
            speed: 1.0,
            progressPercent: 100,
            elapsedMs: 4000,
            remainingMs: 0,
            errorMessage: null,
          },
        });
      }
      assert.equal(
        readerBlocks
          .querySelector('.cr-chunk.is-active')
          ?.getAttribute('data-chunk-index'),
        '3',
      );

      // Verify #setting-page-highlight renders checked by default and persists toggle
      const pageHighlightCheckbox = doc.getElementById(
        'setting-page-highlight',
      ) as HTMLInputElement;
      assert.ok(pageHighlightCheckbox);
      assert.equal(pageHighlightCheckbox.checked, true);
      pageHighlightCheckbox.checked = false;
      pageHighlightCheckbox.dispatchEvent(new dom.window.Event('change'));
      await new Promise((r) => setTimeout(r, 15));
      assert.ok(
        sentCommands.some(
          (c) =>
            c.type === 'CMD_UPDATE_SETTINGS' &&
            (c.settings as { pageHighlight?: boolean }).pageHighlight === false,
        ),
      );

      // Verify macrolanguage alias matching (zh-CN lists cmn-CN-Local) & clearing base 'en' override on "Automatic"
      const langSelect = doc.getElementById(
        'voice-lang-select',
      ) as HTMLSelectElement;
      const overrideSelect = doc.getElementById(
        'voice-override-select',
      ) as HTMLSelectElement;

      langSelect.value = 'zh-CN';
      langSelect.dispatchEvent(new dom.window.Event('change'));
      const zhOptionValues = Array.from(overrideSelect.options).map(
        (o) => o.value,
      );
      assert.ok(zhOptionValues.includes('cmn-CN-Local'));

      langSelect.value = 'en-US';
      langSelect.dispatchEvent(new dom.window.Event('change'));
      assert.equal(overrideSelect.value, 'en-US-Local-Base');
      overrideSelect.value = '';
      overrideSelect.dispatchEvent(new dom.window.Event('change'));
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(overrideSelect.value, '');
      const latestPrefs = (
        storage.data.chrome_reader_settings_v1 as {
          voicePreferences: Record<string, string>;
        }
      ).voicePreferences;
      assert.deepEqual(latestPrefs, {});

      // Clicking #btn-read-selection resolves chrome.windows.getCurrent() and passes windowId
      doc.getElementById('btn-read-selection')!.click();
      await new Promise((r) => setTimeout(r, 20));
      assert.ok(
        sentCommands.some(
          (c) =>
            c.type === 'CMD_EXTRACT_ACTIVE_TAB' &&
            c.mode === 'selection' &&
            c.windowId === 77,
        ),
      );

      // EVT_SNAPSHOT with extractionNotice renders dismissible #extraction-notice-banner and keeps error-card hidden
      for (const listener of runtimeListeners) {
        listener({
          target: 'broadcast',
          type: 'EVT_SNAPSHOT',
          document: xssDoc,
          playback: {
            docId: xssDoc.docId,
            status: 'playing',
            activeEngine: 'web-speech',
            currentChunkIndex: 0,
            totalChunks: xssDoc.chunks.length,
            currentBlockId: 'blk_0',
            currentChunkLang: 'en-US',
            currentVoiceId: 'en-US-Local-Base',
            speed: 1.0,
            progressPercent: 0,
            elapsedMs: 0,
            remainingMs: 4000,
            errorMessage: null,
          },
          isExtracting: false,
          extractionError: null,
          extractionNotice: {
            code: 'CORP_POLICY_BLOCKED',
            message:
              'Chrome Enterprise policy blocked scripting on this host, so headings/lists and in-page highlighting are unavailable. Reading plain selected text instead.',
          },
        });
      }
      const noticeBanner = doc.getElementById('extraction-notice-banner')!;
      const noticeText = doc.getElementById('extraction-notice-text')!;
      assert.equal(noticeBanner.hidden, false);
      assert.match(noticeText.textContent ?? '', /Chrome Enterprise policy/i);
      assert.equal(doc.getElementById('error-card')!.hidden, true);
      doc.getElementById('btn-dismiss-notice')!.click();
      assert.equal(noticeBanner.hidden, true);
    } finally {
      dom.window.close();
      for (const [k, v] of Object.entries(prevGlobals)) {
        if (v === undefined) {
          delete (globalThis as Record<string, unknown>)[k];
        } else {
          (globalThis as Record<string, unknown>)[k] = v;
        }
      }
    }
  });

  it('preserves selection mode on Try Again for ACTIVE_TAB_REQUIRED and resets lastExtractionMode on background EVT_SNAPSHOT', async () => {
    const distSidepanelPath = path.join(
      ROOT_DIR,
      'dist',
      'sidepanel',
      'sidepanel.js',
    );
    if (!fs.existsSync(distSidepanelPath)) {
      await buildExtension();
    }

    const htmlPath = path.join(ROOT_DIR, 'src', 'sidepanel', 'sidepanel.html');
    const html = fs.readFileSync(htmlPath, 'utf8');
    const dom = new JSDOM(html, {
      url: 'chrome-extension://test-ext/sidepanel/sidepanel.html',
    });

    const storage = createMockStorageArea({
      chrome_reader_settings_v1: { ...DEFAULT_SETTINGS, theme: 'light' },
    });
    const sentExtractModes: string[] = [];
    const runtimeListeners: Array<(msg: unknown) => void> = [];

    const genericActiveTabSnapshot = {
      document: null,
      playback: {
        docId: null,
        status: 'idle',
        activeEngine: 'web-speech',
        currentChunkIndex: 0,
        totalChunks: 0,
        currentBlockId: null,
        currentChunkLang: null,
        currentVoiceId: null,
        speed: 1,
        progressPercent: 0,
        elapsedMs: 0,
        remainingMs: 0,
        errorMessage: null,
      },
      isExtracting: false,
      extractionError: {
        code: 'ACTIVE_TAB_REQUIRED',
        message: 'Click the Chrome Reader toolbar icon or press Alt+Shift+R.',
        url: 'https://www.skills.google/paths/4525/course_templates/1504/documents/689381',
      },
    };

    const prevGlobals: Record<string, unknown> = {
      window: (globalThis as Record<string, unknown>).window,
      document: (globalThis as Record<string, unknown>).document,
      HTMLElement: (globalThis as Record<string, unknown>).HTMLElement,
      DOMMatrix: (globalThis as Record<string, unknown>).DOMMatrix,
      chrome: (globalThis as Record<string, unknown>).chrome,
    };

    try {
      (globalThis as Record<string, unknown>).DOMMatrix = class {};
      (globalThis as Record<string, unknown>).window = dom.window;
      (globalThis as Record<string, unknown>).document = dom.window.document;
      (globalThis as Record<string, unknown>).HTMLElement = dom.window.HTMLElement;
      (globalThis as Record<string, unknown>).chrome = {
        storage: {
          local: storage,
          onChanged: { addListener: () => {} },
        },
        i18n: {
          detectLanguage: async () => ({
            isReliable: true,
            languages: [{ language: 'en', percentage: 99 }],
          }),
        },
        windows: {
          getCurrent: async () => ({ id: 88 }),
        },
        runtime: {
          getURL: (rel: string) => `chrome-extension://test-ext/${rel}`,
          onMessage: {
            addListener: (fn: (msg: unknown) => void) => {
              runtimeListeners.push(fn);
            },
          },
          sendMessage: async (msg: { type: string; mode?: string }) => {
            if (msg.type === 'CMD_EXTRACT_ACTIVE_TAB') {
              sentExtractModes.push(String(msg.mode));
              return { ok: true, snapshot: genericActiveTabSnapshot };
            }
            if (msg.type === 'CMD_GET_SNAPSHOT') {
              return {
                ok: true,
                snapshot: {
                  ...genericActiveTabSnapshot,
                  extractionError: {
                    code: 'ACTIVE_TAB_REQUIRED',
                    message:
                      'Chrome requires an explicit gesture on the active tab before reading your selection. Right-click your highlighted text and choose "Read selected text aloud", or click the Chrome Reader toolbar icon or press Alt+Shift+R.',
                    url: 'https://www.skills.google/paths/4525/course_templates/1504/documents/689381',
                  },
                },
              };
            }
            if (msg.type === 'CMD_LIST_VOICES') {
              return { ok: true, voices: [] };
            }
            return { ok: true, state: {} };
          },
        },
      };

      await import(`${distSidepanelPath}?test=${Date.now()}_retry`);
      await new Promise((r) => setTimeout(r, 30));

      const doc = dom.window.document;
      const clickTryAgain = async () => {
        const tryAgainBtn = Array.from(
          doc.querySelectorAll<HTMLButtonElement>('#error-actions button'),
        ).find((b) => b.textContent === 'Try Again');
        assert.ok(tryAgainBtn, 'Expected Try Again button on ACTIVE_TAB_REQUIRED card');
        tryAgainBtn.click();
        await new Promise((r) => setTimeout(r, 20));
      };

      // 1. Initial ACTIVE_TAB_REQUIRED card has selection guidance -> Try Again dispatches mode: 'selection'
      await clickTryAgain();
      assert.equal(sentExtractModes.at(-1), 'selection');

      // 2. Subsequent local extractFromActiveTab('selection') keeps lastExtractionMode = 'selection'
      // even when the returned error message does not mention "Read selected text aloud"
      doc.getElementById('btn-read-selection')!.click();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(sentExtractModes.at(-1), 'selection');
      await clickTryAgain();
      assert.equal(sentExtractModes.at(-1), 'selection');

      // 3. Background-initiated EVT_SNAPSHOT resets lastExtractionMode to 'auto'
      for (const listener of runtimeListeners) {
        listener({
          target: 'broadcast',
          type: 'EVT_SNAPSHOT',
          ...genericActiveTabSnapshot,
        });
      }
      await clickTryAgain();
      assert.equal(sentExtractModes.at(-1), 'auto');

      // 4. Background-initiated EVT_EXTRACTION_STATUS (loading: true -> error) also resets lastExtractionMode to 'auto'
      doc.getElementById('btn-read-selection')!.click();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(sentExtractModes.at(-1), 'selection');
      for (const listener of runtimeListeners) {
        listener({
          target: 'broadcast',
          type: 'EVT_EXTRACTION_STATUS',
          loading: true,
          error: null,
        });
      }
      for (const listener of runtimeListeners) {
        listener({
          target: 'broadcast',
          type: 'EVT_EXTRACTION_STATUS',
          loading: false,
          error: genericActiveTabSnapshot.extractionError,
        });
      }
      await clickTryAgain();
      assert.equal(sentExtractModes.at(-1), 'auto');
    } finally {
      dom.window.close();
      for (const [k, v] of Object.entries(prevGlobals)) {
        if (v === undefined) {
          delete (globalThis as Record<string, unknown>)[k];
        } else {
          (globalThis as Record<string, unknown>)[k] = v;
        }
      }
    }
  });

  it('renders #app-version in Side Panel DOM matching manifest version', async () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'),
    ) as { version: string };
    const distSidepanelPath = path.join(ROOT_DIR, 'dist', 'sidepanel', 'sidepanel.js');
    const srcSidepanelPath = path.join(ROOT_DIR, 'src', 'sidepanel', 'sidepanel.ts');
    if (
      !fs.existsSync(distSidepanelPath) ||
      fs.statSync(srcSidepanelPath).mtimeMs > fs.statSync(distSidepanelPath).mtimeMs
    ) {
      await buildExtension();
    }

    const html = fs.readFileSync(
      path.join(ROOT_DIR, 'src', 'sidepanel', 'sidepanel.html'),
      'utf8',
    );
    const dom = new JSDOM(html, {
      url: 'chrome-extension://test-ext/sidepanel/sidepanel.html',
    });
    const storage = createMockStorageArea({
      chrome_reader_settings_v1: { ...DEFAULT_SETTINGS, theme: 'light' },
    });
    const prevGlobals: Record<string, unknown> = {
      window: (globalThis as Record<string, unknown>).window,
      document: (globalThis as Record<string, unknown>).document,
      HTMLElement: (globalThis as Record<string, unknown>).HTMLElement,
      DOMMatrix: (globalThis as Record<string, unknown>).DOMMatrix,
      chrome: (globalThis as Record<string, unknown>).chrome,
    };

    try {
      (globalThis as Record<string, unknown>).DOMMatrix = class {};
      (globalThis as Record<string, unknown>).window = dom.window;
      (globalThis as Record<string, unknown>).document = dom.window.document;
      (globalThis as Record<string, unknown>).HTMLElement = dom.window.HTMLElement;
      (globalThis as Record<string, unknown>).chrome = {
        storage: { local: storage, onChanged: { addListener: () => {} } },
        i18n: {
          detectLanguage: async () => ({
            isReliable: true,
            languages: [{ language: 'en', percentage: 99 }],
          }),
        },
        windows: { getCurrent: async () => ({ id: 90 }) },
        runtime: {
          getManifest: () => ({ version: pkg.version }),
          getURL: (rel: string) => `chrome-extension://test-ext/${rel}`,
          onMessage: { addListener: () => {} },
          sendMessage: async (msg: { type: string }) => {
            if (msg.type === 'CMD_GET_SNAPSHOT') {
              return {
                ok: true,
                snapshot: {
                  document: null,
                  playback: {
                    docId: null,
                    status: 'idle',
                    activeEngine: 'web-speech',
                    currentChunkIndex: 0,
                    totalChunks: 0,
                    currentBlockId: null,
                    currentChunkLang: null,
                    currentVoiceId: null,
                    speed: 1,
                    progressPercent: 0,
                    elapsedMs: 0,
                    remainingMs: 0,
                    errorMessage: null,
                  },
                  isExtracting: false,
                  extractionError: null,
                },
              };
            }
            if (msg.type === 'CMD_LIST_VOICES') {
              return { ok: true, voices: [] };
            }
            return { ok: true, state: {} };
          },
        },
      };

      await import(`${distSidepanelPath}?test=${Date.now()}_ver`);
      await new Promise((r) => setTimeout(r, 30));

      const appVersionEl = dom.window.document.getElementById('app-version');
      assert.ok(appVersionEl, 'Expected #app-version element in Side Panel DOM');
      assert.equal(appVersionEl.textContent?.trim(), `v${pkg.version}`);
      assert.notEqual(appVersionEl.textContent?.trim(), 'v1.1.1');
    } finally {
      dom.window.close();
      for (const [k, v] of Object.entries(prevGlobals)) {
        if (v === undefined) {
          delete (globalThis as Record<string, unknown>)[k];
        } else {
          (globalThis as Record<string, unknown>)[k] = v;
        }
      }
    }
  });

  it('retries selection mode on EMPTY_CONTENT and UNKNOWN after Selection click and resets mode on empty paste', async () => {
    const srcSidepanelPath = path.join(ROOT_DIR, 'src', 'sidepanel', 'sidepanel.ts');
    const srcUiStatePath = path.join(ROOT_DIR, 'src', 'sidepanel', 'ui-state.ts');
    const distSidepanelPath = path.join(ROOT_DIR, 'dist', 'sidepanel', 'sidepanel.js');
    if (
      !fs.existsSync(distSidepanelPath) ||
      fs.statSync(srcSidepanelPath).mtimeMs > fs.statSync(distSidepanelPath).mtimeMs ||
      fs.statSync(srcUiStatePath).mtimeMs > fs.statSync(distSidepanelPath).mtimeMs
    ) {
      await buildExtension();
    }

    const html = fs.readFileSync(
      path.join(ROOT_DIR, 'src', 'sidepanel', 'sidepanel.html'),
      'utf8',
    );
    const dom = new JSDOM(html, {
      url: 'chrome-extension://test-ext/sidepanel/sidepanel.html',
    });
    const storage = createMockStorageArea({
      chrome_reader_settings_v1: { ...DEFAULT_SETTINGS, theme: 'light' },
    });
    const sentExtractModes: string[] = [];
    const runtimeListeners: Array<(msg: unknown) => void> = [];

    const emptyPlayback = {
      docId: null,
      status: 'idle',
      activeEngine: 'web-speech',
      currentChunkIndex: 0,
      totalChunks: 0,
      currentBlockId: null,
      currentChunkLang: null,
      currentVoiceId: null,
      speed: 1,
      progressPercent: 0,
      elapsedMs: 0,
      remainingMs: 0,
      errorMessage: null,
    };

    let nextExtractError = {
      code: 'EMPTY_CONTENT',
      message:
        'No readable text is currently selected in the main page. If your selection is inside an embedded frame, right-click the highlighted text and choose "Read selected text aloud".',
      url: 'https://www.skills.google/paths/4525/course_templates/1504/documents/689350',
    };

    const prevGlobals: Record<string, unknown> = {
      window: (globalThis as Record<string, unknown>).window,
      document: (globalThis as Record<string, unknown>).document,
      HTMLElement: (globalThis as Record<string, unknown>).HTMLElement,
      DOMMatrix: (globalThis as Record<string, unknown>).DOMMatrix,
      chrome: (globalThis as Record<string, unknown>).chrome,
    };

    try {
      (globalThis as Record<string, unknown>).DOMMatrix = class {};
      (globalThis as Record<string, unknown>).window = dom.window;
      (globalThis as Record<string, unknown>).document = dom.window.document;
      (globalThis as Record<string, unknown>).HTMLElement = dom.window.HTMLElement;
      (globalThis as Record<string, unknown>).chrome = {
        storage: { local: storage, onChanged: { addListener: () => {} } },
        i18n: {
          detectLanguage: async () => ({
            isReliable: true,
            languages: [{ language: 'en', percentage: 99 }],
          }),
        },
        windows: { getCurrent: async () => ({ id: 91 }) },
        runtime: {
          getURL: (rel: string) => `chrome-extension://test-ext/${rel}`,
          onMessage: {
            addListener: (fn: (msg: unknown) => void) => {
              runtimeListeners.push(fn);
            },
          },
          sendMessage: async (msg: { type: string; mode?: string }) => {
            if (msg.type === 'CMD_GET_SNAPSHOT') {
              return {
                ok: true,
                snapshot: {
                  document: null,
                  playback: emptyPlayback,
                  isExtracting: false,
                  extractionError: null,
                },
              };
            }
            if (msg.type === 'CMD_EXTRACT_ACTIVE_TAB') {
              sentExtractModes.push(String(msg.mode));
              return {
                ok: true,
                snapshot: {
                  document: null,
                  playback: emptyPlayback,
                  isExtracting: false,
                  extractionError: nextExtractError,
                },
              };
            }
            if (msg.type === 'CMD_LIST_VOICES') {
              return { ok: true, voices: [] };
            }
            return { ok: true, state: {} };
          },
        },
      };

      await import(`${distSidepanelPath}?test=${Date.now()}_sel_retry`);
      await new Promise((r) => setTimeout(r, 30));

      const doc = dom.window.document;
      const getErrorButtons = () =>
        Array.from(doc.querySelectorAll<HTMLButtonElement>('#error-actions button'));

      // 1. Click Selection -> EMPTY_CONTENT -> shows Retry Selection -> click dispatches mode: 'selection'
      doc.getElementById('btn-read-selection')!.click();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(sentExtractModes.at(-1), 'selection');

      const retrySelBtn = getErrorButtons().find((b) => b.textContent === 'Retry Selection');
      assert.ok(retrySelBtn, 'Expected Retry Selection button on selection EMPTY_CONTENT card');
      assert.equal(
        getErrorButtons().some((b) => b.textContent === 'Retry Article'),
        false,
      );
      retrySelBtn.click();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(sentExtractModes.at(-1), 'selection');

      // 2. Selection -> UNKNOWN -> shows Try Again -> click dispatches mode: 'selection'
      nextExtractError = {
        code: 'UNKNOWN',
        message: 'Unexpected script hiccup.',
        url: 'https://www.skills.google/paths/4525/course_templates/1504/documents/689350',
      };
      doc.getElementById('btn-read-selection')!.click();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(sentExtractModes.at(-1), 'selection');

      const tryAgainBtn = getErrorButtons().find((b) => b.textContent === 'Try Again');
      assert.ok(tryAgainBtn, 'Expected Try Again button on UNKNOWN card');
      tryAgainBtn.click();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(sentExtractModes.at(-1), 'selection');

      // 3. Background EVT_SNAPSHOT with selection-scoped EMPTY_CONTENT still renders Retry Selection -> 'selection'
      for (const listener of runtimeListeners) {
        listener({
          target: 'broadcast',
          type: 'EVT_SNAPSHOT',
          document: null,
          playback: emptyPlayback,
          isExtracting: false,
          extractionError: {
            code: 'EMPTY_CONTENT',
            message:
              'No readable text is currently selected in the main page. If your selection is inside an embedded frame, right-click the highlighted text and choose "Read selected text aloud".',
            url: 'https://www.skills.google/paths/4525/course_templates/1504/documents/689350',
          },
        });
      }
      const bgRetrySelBtn = getErrorButtons().find((b) => b.textContent === 'Retry Selection');
      assert.ok(bgRetrySelBtn, 'Expected Retry Selection after selection-scoped EVT_SNAPSHOT');
      bgRetrySelBtn.click();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(sentExtractModes.at(-1), 'selection');

      // 4. Empty paste after a Selection error resets lastExtractionMode to 'auto' -> Retry Article (not Retry Selection)
      const pasteArea = doc.getElementById('paste-textarea') as HTMLTextAreaElement;
      pasteArea.value = '   ';
      doc.getElementById('btn-read-pasted')!.click();
      await new Promise((r) => setTimeout(r, 20));

      assert.equal(
        getErrorButtons().some((b) => b.textContent === 'Retry Selection'),
        false,
        'Empty paste must not inherit stale Retry Selection button',
      );
      const retryArticleBtn = getErrorButtons().find((b) => b.textContent === 'Retry Article');
      assert.ok(retryArticleBtn, 'Expected Retry Article after empty paste');
      retryArticleBtn.click();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(sentExtractModes.at(-1), 'article');
    } finally {
      dom.window.close();
      for (const [k, v] of Object.entries(prevGlobals)) {
        if (v === undefined) {
          delete (globalThis as Record<string, unknown>)[k];
        } else {
          (globalThis as Record<string, unknown>)[k] = v;
        }
      }
    }
  });
});
