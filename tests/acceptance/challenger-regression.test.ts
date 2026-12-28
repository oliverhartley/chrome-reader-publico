import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { PDFDocument, StandardFonts, degrees } from 'pdf-lib';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';

import { buildExtension } from '../../scripts/build.mjs';
import { verifyDist } from '../../scripts/verify-dist.mjs';
import { createServiceWorkerController } from '../../src/background/service-worker.js';
import { runPageExtraction } from '../../src/content/extract-injected.js';
import {
  createPageHighlighter,
  indexElementText,
} from '../../src/content/page-highlighter.js';
import {
  cleanSpokenText,
  stripBoilerplateFromRoot,
  walkSemanticBlocks,
} from '../../src/extraction/noise-filter.js';
import { extractPdfFromBytes } from '../../src/extraction/pdf-extractor.js';
import {
  extractSelection,
  hasEmbeddedIframeInComposedTree,
  resolveHighlightableSelectionRanges,
  splitPlainSelectionToBlocks,
} from '../../src/extraction/selection-extractor.js';
import {
  detectDocumentAndBlockLanguages,
  normalizeBcp47,
} from '../../src/language/language-detector.js';
import type {
  OffscreenMessage,
  OffscreenResponse,
} from '../../src/offscreen/offscreen.js';
import {
  buildChunkSsml,
  buildDocumentModel,
  getProsodyForChunk,
} from '../../src/parsing/prosody-builder.js';
import { splitSentences } from '../../src/parsing/sentence-splitter.js';
import {
  DEFAULT_SETTINGS,
  MAX_CHUNK_CHARS,
  PAGE_HIGHLIGHT_BLOCK_NAME,
  PAGE_HIGHLIGHT_CHUNK_NAME,
} from '../../src/shared/constants.js';
import { createSettingsStore, type StorageArea } from '../../src/shared/storage.js';
import type {
  DocumentModel,
  PlaybackState,
  VoiceInfo,
} from '../../src/shared/types.js';
import {
  clearVoiceOverrideForLanguage,
  formatErrorCard,
} from '../../src/sidepanel/ui-state.js';
import { SpeechEngine } from '../../src/tts/speech-engine.js';
import type {
  PlaybackResult,
  WebSpeechDriverLike,
} from '../../src/tts/tts-types.js';
import { formatUtteranceTextForSpeech } from '../../src/tts/web-speech-driver.js';

function isWellFormedUtf16(s: string): boolean {
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= s.length) return false;
      const next = s.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return false;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

function createMemoryStorage(initial: Record<string, unknown> = {}): StorageArea {
  const store: Record<string, unknown> = structuredClone(initial);
  return {
    async get(keys) {
      if (typeof keys === 'string') {
        return { [keys]: store[keys] };
      }
      if (Array.isArray(keys)) {
        const out: Record<string, unknown> = {};
        for (const k of keys) out[k] = store[k];
        return out;
      }
      return { ...store };
    },
    async set(items) {
      Object.assign(store, items);
    },
  };
}

function makeSampleDoc(docId = 'doc_reg_1'): DocumentModel {
  return buildDocumentModel({
    docId,
    title: 'Regression Document',
    url: 'https://example.com/reg',
    sourceType: 'article',
    primaryLanguage: {
      language: 'en-US',
      baseLanguage: 'en',
      source: 'chrome-i18n',
      confidence: 99,
      isReliable: true,
    },
    blocks: [
      { kind: 'p', text: 'First sentence. Second sentence.' },
      { kind: 'p', text: 'Third sentence in paragraph two.' },
    ],
  });
}

describe('Challenger Gate 2 Regression Suite', () => {
  describe('1. ServiceWorkerController Command Serialization & Single-Hydration', () => {
    it('serializes concurrent CMD_PLAY + CMD_STOP so CMD_STOP wins even with slower OFFSCREEN_PLAY IPC', async () => {
      const doc = makeSampleDoc('doc_sw_play_stop');
      const webSpeech: WebSpeechDriverLike = {
        async listVoices() {
          return [];
        },
        async speak(_chunk, _v, _l, _s, signal) {
          return new Promise<PlaybackResult>((resolve) => {
            if (signal?.aborted) {
              resolve({ completed: false, aborted: true, paused: false });
              return;
            }
            const timer = setTimeout(() => {
              resolve({ completed: true, aborted: false, paused: false });
            }, 60);
            signal?.addEventListener(
              'abort',
              () => {
                clearTimeout(timer);
                resolve({ completed: false, aborted: true, paused: false });
              },
              { once: true },
            );
          });
        },
        pause() {},
        stop() {},
      };
      const engine = new SpeechEngine({ webSpeechDriver: webSpeech });
      const settingsMem = createMemoryStorage();
      const sessionMem = createMemoryStorage();

      const sw = createServiceWorkerController({
        settingsStore: createSettingsStore(settingsMem),
        sessionStorage: sessionMem,
        offscreen: { createDocument: async () => {} },
        runtime: {
          getContexts: async () => [{ contextType: 'OFFSCREEN_DOCUMENT' }],
          getURL: (p) => `chrome-extension://test/${p}`,
        },
        sendOffscreenMessage: async (
          msg: OffscreenMessage,
        ): Promise<OffscreenResponse> => {
          const ipcLatency =
            msg.type === 'OFFSCREEN_PLAY'
              ? 35
              : msg.type === 'OFFSCREEN_STOP'
                ? 2
                : 5;
          await delay(ipcLatency);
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
            case 'OFFSCREEN_STOP':
              engine.stop();
              return { ok: true, state: engine.getState() };
            case 'OFFSCREEN_GET_STATE':
              return { ok: true, state: engine.getState() };
            default:
              return { ok: false, error: `Unexpected ${msg.type}` };
          }
        },
      });

      await sw.handleMessage({
        target: 'background',
        type: 'CMD_LOAD_DOCUMENT',
        document: doc,
        autoPlay: false,
      });

      await Promise.all([
        sw.handleMessage({ target: 'background', type: 'CMD_PLAY' }),
        delay(5).then(() =>
          sw.handleMessage({ target: 'background', type: 'CMD_STOP' }),
        ),
      ]);

      assert.equal(sw.getSnapshot().playback.status, 'stopped');
      assert.equal(engine.getState().status, 'stopped');
      engine.stop();
    });

    it('rehydrates offscreen at most once across concurrent [CMD_PLAY, CMD_NEXT_SENTENCE, CMD_STOP] after offscreen restart', async () => {
      const doc = makeSampleDoc('doc_sw_rehydrate');
      const settingsMem = createMemoryStorage();
      const sessionMem = createMemoryStorage();

      const oldEngine = new SpeechEngine();
      const oldSw = createServiceWorkerController({
        settingsStore: createSettingsStore(settingsMem),
        sessionStorage: sessionMem,
        offscreen: { createDocument: async () => {} },
        runtime: {
          getContexts: async () => [{ contextType: 'OFFSCREEN_DOCUMENT' }],
        },
        sendOffscreenMessage: async (msg) => {
          if (msg.type === 'OFFSCREEN_LOAD_DOC') {
            return {
              ok: true,
              state: oldEngine.loadDocument(msg.document, msg.settings, {
                autoPlay: msg.autoPlay,
              }),
            };
          }
          return { ok: true, state: oldEngine.getState() };
        },
      });
      await oldSw.handleMessage({
        target: 'background',
        type: 'CMD_LOAD_DOCUMENT',
        document: doc,
        autoPlay: false,
      });

      // Fresh restarted offscreen (docId === null) and fresh SW restoring from sessionStorage
      const freshEngine = new SpeechEngine({
        webSpeechDriver: {
          async listVoices() {
            return [];
          },
          async speak() {
            await delay(30);
            return { completed: true, aborted: false, paused: false };
          },
          pause() {},
          stop() {},
        },
      });
      let loadDocCalls = 0;
      const callOrder: string[] = [];

      const sw2 = createServiceWorkerController({
        settingsStore: createSettingsStore(settingsMem),
        sessionStorage: sessionMem,
        offscreen: { createDocument: async () => {} },
        runtime: {
          getContexts: async () => [{ contextType: 'OFFSCREEN_DOCUMENT' }],
        },
        sendOffscreenMessage: async (
          msg: OffscreenMessage,
        ): Promise<OffscreenResponse> => {
          callOrder.push(msg.type);
          await delay(8);
          switch (msg.type) {
            case 'OFFSCREEN_GET_STATE':
              return { ok: true, state: freshEngine.getState() };
            case 'OFFSCREEN_LOAD_DOC':
              loadDocCalls += 1;
              return {
                ok: true,
                state: freshEngine.loadDocument(msg.document, msg.settings, {
                  autoPlay: msg.autoPlay,
                  initialChunkIndex: msg.initialChunkIndex,
                  initialSpeed: msg.initialSpeed,
                }),
              };
            case 'OFFSCREEN_PLAY':
              await freshEngine.play(msg.fromChunkIndex);
              return { ok: true, state: freshEngine.getState() };
            case 'OFFSCREEN_SEEK_CHUNK':
              await freshEngine.seekChunk(msg.chunkIndex, msg.autoPlay);
              return { ok: true, state: freshEngine.getState() };
            case 'OFFSCREEN_STOP':
              freshEngine.stop();
              return { ok: true, state: freshEngine.getState() };
            default:
              return { ok: false, error: `Unexpected ${msg.type}` };
          }
        },
      });

      await Promise.all([
        sw2.handleMessage({ target: 'background', type: 'CMD_PLAY' }),
        sw2.handleMessage({ target: 'background', type: 'CMD_NEXT_SENTENCE' }),
        sw2.handleMessage({ target: 'background', type: 'CMD_STOP' }),
      ]);

      assert.equal(loadDocCalls, 1, `Expected single rehydration, got ${loadDocCalls} (${callOrder.join(', ')})`);
      assert.equal(sw2.getSnapshot().playback.status, 'stopped');
      assert.equal(sw2.getSnapshot().playback.currentChunkIndex, 0);
      assert.equal(freshEngine.getState().status, 'stopped');
      assert.equal(freshEngine.getState().currentChunkIndex, 0);
    });
  });

  describe('2. SpeechEngine Voice Override Change While Paused', () => {
    it('discards paused voice selection when voicePreferences change so resume() uses the new voice', async () => {
      const doc = makeSampleDoc('doc_pause_switch');
      let stopCount = 0;
      const spokenVoices: Array<string | null> = [];
      let resolveSpeak: ((r: PlaybackResult) => void) | null = null;

      const voices: VoiceInfo[] = [
        {
          id: 'ws-en-1',
          name: 'English 1',
          lang: 'en-US',
          engine: 'web-speech',
          qualityScore: 70,
          supportsSsmlProsody: false,
          supportsSsmlEmphasis: false,
        },
        {
          id: 'ws-en-2',
          name: 'English 2',
          lang: 'en-US',
          engine: 'web-speech',
          qualityScore: 60,
          supportsSsmlProsody: false,
          supportsSsmlEmphasis: false,
        },
      ];

      const engine = new SpeechEngine({
        sleep: async () => true,
        webSpeechDriver: {
          async listVoices() {
            return voices;
          },
          speak(_chunk, voice, _lang, _speed, signal) {
            spokenVoices.push(voice?.id ?? null);
            return new Promise<PlaybackResult>((resolve) => {
              resolveSpeak = resolve;
              if (signal?.aborted) {
                resolveSpeak = null;
                resolve({ completed: false, aborted: true, paused: false });
                return;
              }
              signal?.addEventListener(
                'abort',
                () => {
                  resolveSpeak = null;
                  resolve({ completed: false, aborted: true, paused: false });
                },
                { once: true },
              );
            });
          },
          pause() {},
          stop() {
            stopCount += 1;
            resolveSpeak?.({ completed: false, aborted: true, paused: false });
            resolveSpeak = null;
          },
        },
      });

      engine.loadDocument(doc, DEFAULT_SETTINGS);
      await engine.play(0);
      await delay(15);
      assert.equal(spokenVoices.at(-1), 'ws-en-1');

      engine.pause();
      assert.equal(engine.getState().status, 'paused');

      const stopCountBeforeSwitch = stopCount;
      const updated = engine.updateSettings({
        ...DEFAULT_SETTINGS,
        voicePreferences: { 'en-US': 'ws-en-2' },
      });
      assert.equal(updated.currentVoiceId, null);
      assert.equal(stopCount > stopCountBeforeSwitch, true);

      await engine.resume();
      await delay(15);
      assert.equal(spokenVoices.at(-1), 'ws-en-2');
      engine.stop();
    });
  });

  describe('3. Noise Filtering: Nested Lists, Banner Wrapper, Years, Citations & Balanced URL Parens', () => {
    it('extracts deeply nested ul/ol inside li wrapper divs without losing items or duplicating parent text', () => {
      const dom = new JSDOM(`<!doctype html><html><body>
        <ul>
          <li>
            <p>Outer item 1</p>
            <ul>
              <li>Inner item A</li>
              <li><p>Inner item B</p></li>
            </ul>
          </li>
          <li>
            <div class="wrap">
              <p>Outer item 2</p>
              <div class="inner">
                <ol>
                  <li>Deep nested item C</li>
                  <li>
                    <div class="deeper"><ul><li>Deeper item D</li></ul></div>
                  </li>
                </ol>
              </div>
            </div>
          </li>
        </ul>
      </body></html>`);

      const blocks = walkSemanticBlocks(dom.window.document.body);
      assert.deepEqual(
        blocks.map((b) => `${b.kind}:${b.text}`),
        [
          'li:Outer item 1',
          'li:Inner item A',
          'li:Inner item B',
          'li:Outer item 2',
          'li:Deep nested item C',
          'li:Deeper item D',
        ],
      );
    });

    it('preserves BANNER_CLASS_ID_SELECTOR wrapper containing <main>, <article>, or [role="main"]', () => {
      const dom = new JSDOM(`<!doctype html><html><body>
        <div class="cookie-banner">Accept cookies now</div>
        <div class="cookie-consent-shell">
          <div class="share-overlay">Share bar</div>
          <main>
            <h1>Real Main Title</h1>
            <p>Essential article body content.</p>
          </main>
        </div>
        <div class="shareholder-layout">
          <article><p>Article inside share-prefixed wrapper.</p></article>
        </div>
        <div class="share-widget-wrapper">
          <div role="main"><p>Role main preserved.</p></div>
        </div>
      </body></html>`);

      stripBoilerplateFromRoot(dom.window.document);

      assert.equal(dom.window.document.querySelector('.cookie-banner'), null);
      assert.equal(dom.window.document.querySelector('.share-overlay'), null);
      assert.ok(dom.window.document.querySelector('main h1'));
      assert.ok(dom.window.document.querySelector('article p'));
      assert.ok(dom.window.document.querySelector('[role="main"] p'));
    });

    it('preserves 4-digit year brackets [2026], separates Word[1][2]next, and strips balanced-paren URLs cleanly', () => {
      assert.equal(
        cleanSpokenText('In [2026] we saw [sic] and [emphasis added] across [1999].'),
        'In [2026] we saw [sic] and [emphasis added] across [1999].',
      );
      assert.equal(cleanSpokenText('Word[1][2]next'), 'Word next');
      assert.equal(
        cleanSpokenText('Adjacent citations[1][2] and range [1, 2, 10–14] and [citation needed] end.'),
        'Adjacent citations and range and end.',
      );
      assert.equal(
        cleanSpokenText('Wiki https://en.wikipedia.org/wiki/Foo_(bar) is cool.'),
        'Wiki is cool.',
      );
      assert.equal(
        cleanSpokenText('See (https://en.wikipedia.org/wiki/Foo_(bar)). Next.'),
        'See. Next.',
      );
    });
  });

  describe('4. Prosody Builder: No Block-Language Bleed & Safe XML Control-Char Stripping', () => {
    it('does not bleed blockLanguages onto subsequent blocks when earlier empty blocks are skipped', () => {
      const model = buildDocumentModel({
        docId: 'doc_no_bleed',
        title: 'Lang Test',
        url: 'https://example.com',
        sourceType: 'article',
        primaryLanguage: {
          language: 'en-US',
          baseLanguage: 'en',
          source: 'chrome-i18n',
          confidence: 99,
          isReliable: true,
        },
        blocks: [
          { kind: 'p', text: '   \n\t  ' },
          { kind: 'p', text: 'Bonjour tout le monde, ceci est un paragraphe français complet.' },
          { kind: 'p', text: 'This following English paragraph must stay primary English.' },
        ],
        blockLanguages: { blk_1: 'fr-FR' },
      });

      assert.equal(model.blocks.length, 2);
      assert.equal(model.blocks[0].id, 'blk_0');
      assert.equal(model.blocks[0].lang, 'fr-FR');
      assert.equal(model.blocks[1].id, 'blk_1');
      assert.equal(model.blocks[1].lang, undefined);
      assert.equal(model.chunks[0].lang, 'fr-FR');
      assert.equal(model.chunks[1].lang, 'en-US');
    });

    it('strips illegal XML 1.0 control characters from buildChunkSsml output while escaping special XML chars', () => {
      const ssml = buildChunkSsml(
        'AT&T <tag> "q" \'s\' ]]> bell\u0007nul\u0000vt\u000Bff\u000Cus\u001F',
        getProsodyForChunk('h1'),
        { includeEmphasis: true },
      );
      assert.equal(
        /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(ssml),
        false,
        `Illegal XML 1.0 control characters remained in SSML: ${ssml}`,
      );
      assert.ok(ssml.includes('AT&amp;T &lt;tag&gt; &quot;q&quot; &apos;s&apos; ]]&gt;'));
    });
  });

  describe('5. PDF Extraction: 90°/270° Rotation & Negative page.view Coordinates', () => {
    it('extracts real pdf-lib + pdfjs-dist 90° and 270° rotated multi-line text in proper reading order', async () => {
      const pdfDoc = await PDFDocument.create();
      const font = await pdfDoc.embedFont(StandardFonts.Helvetica);

      // Page 1: 90-degree rotated text (text advances +y, lines advance +x)
      const p1 = pdfDoc.addPage([612, 792]);
      p1.setRotation(degrees(90));
      p1.drawText('Sideways', { x: 200, y: 300, size: 14, font, rotate: degrees(90) });
      p1.drawText('Text', { x: 200, y: 370, size: 14, font, rotate: degrees(90) });
      p1.drawText('Second', { x: 230, y: 300, size: 14, font, rotate: degrees(90) });
      p1.drawText('Line', { x: 230, y: 360, size: 14, font, rotate: degrees(90) });

      // Page 2: 270-degree rotated text (text advances -y, lines advance -x)
      const p2 = pdfDoc.addPage([612, 792]);
      p2.setRotation(degrees(270));
      p2.drawText('Downward', { x: 400, y: 500, size: 14, font, rotate: degrees(270) });
      p2.drawText('Start', { x: 400, y: 420, size: 14, font, rotate: degrees(270) });
      p2.drawText('Next', { x: 370, y: 500, size: 14, font, rotate: degrees(270) });
      p2.drawText('Row', { x: 370, y: 455, size: 14, font, rotate: degrees(270) });

      const bytes = await pdfDoc.save();
      const res = await extractPdfFromBytes(
        bytes,
        'rotated.pdf',
        'https://example.com/rotated.pdf',
        { getDocument: pdfjsLib.getDocument },
      );

      assert.equal(res.kind, 'blocks');
      if (res.kind === 'blocks') {
        const p1Text = res.blocks
          .filter((b) => b.pageNumber === 1)
          .map((b) => b.text)
          .join(' ');
        const p2Text = res.blocks
          .filter((b) => b.pageNumber === 2)
          .map((b) => b.text)
          .join(' ');
        assert.ok(
          p1Text.includes('Sideways Text') && p1Text.includes('Second Line'),
          `Expected 90° lines preserved, got: ${p1Text}`,
        );
        assert.ok(
          p2Text.includes('Downward Start') && p2Text.includes('Next Row'),
          `Expected 270° lines preserved, got: ${p2Text}`,
        );
      }
    });

    it('handles negative page.view centered spanning heading and negative-X word spacing cleanly', async () => {
      const res = await extractPdfFromBytes(
        new Uint8Array([1, 2, 3]),
        'neg.pdf',
        'https://example.com/neg.pdf',
        {
          getDocument: () => ({
            promise: Promise.resolve({
              numPages: 1,
              getPage: async () => ({
                view: [-300, -400, 300, 400],
                getTextContent: async () => ({
                  items: [
                    // Centered H1 (x: -90..90, width 180 <= 0.55*600, center = 0)
                    { str: 'Short Centered H1', transform: [20, 0, 0, 20, -90, 300], width: 180, height: 20, fontName: 'F1' },
                    // 2-column band below (4 lines >= 4, gutter -70..50 > 15% of 600)
                    { str: 'Left', transform: [12, 0, 0, 12, -250, 220], width: 25, height: 12, fontName: 'F1' },
                    { str: 'column 1.', transform: [12, 0, 0, 12, -220, 220], width: 60, height: 12, fontName: 'F1' },
                    { str: 'Right column 1.', transform: [12, 0, 0, 12, 50, 220], width: 120, height: 12, fontName: 'F1' },
                    { str: 'Left column 2.', transform: [12, 0, 0, 12, -250, 200], width: 120, height: 12, fontName: 'F1' },
                    { str: 'Right column 2.', transform: [12, 0, 0, 12, 50, 200], width: 120, height: 12, fontName: 'F1' },
                  ],
                  styles: { F1: { fontFamily: 'sans-serif' } },
                }),
              }),
            }),
          }),
        },
      );

      assert.equal(res.kind, 'blocks');
      if (res.kind === 'blocks') {
        assert.deepEqual(
          res.blocks.map((b) => `${b.kind}:${b.text}`),
          [
            'h1:Short Centered H1',
            'p:Left column 1. Left column 2.',
            'p:Right column 1. Right column 2.',
          ],
        );
      }
    });
  });

  describe('6. Sentence Splitter: Case-Sensitive no./art. & Grapheme Hard Cap', () => {
    it('splits on lowercase sentence-final no. and art. while keeping capitalized No. 5 and Art. 3 merged', () => {
      assert.deepEqual(
        splitSentences('I told him no. Then I studied art. Later we left.', 'en-US'),
        ['I told him no.', 'Then I studied art.', 'Later we left.'],
      );
      assert.deepEqual(
        splitSentences('Compare No. 5 and Art. 3 in the manual. Next item.', 'en-US'),
        ['Compare No. 5 and Art. 3 in the manual.', 'Next item.'],
      );
    });

    it('caps single pathological grapheme clusters > 260 code units without exceeding MAX_CHUNK_CHARS or splitting surrogates', () => {
      const zalgo = 'a' + '\u0301'.repeat(300) + 'b';
      const chunks = splitSentences(zalgo, 'en-US');
      assert.ok(chunks.length >= 2);
      for (const chunk of chunks) {
        assert.ok(chunk.length > 0 && chunk.length <= MAX_CHUNK_CHARS);
      }

      const emojiCluster = '👩' + '\u200d🔬'.repeat(180);
      const emojiChunks = splitSentences(emojiCluster, 'en-US');
      assert.ok(emojiChunks.length >= 2);
      for (const chunk of emojiChunks) {
        assert.ok(chunk.length > 0 && chunk.length <= MAX_CHUNK_CHARS);
        assert.equal(isWellFormedUtf16(chunk), true, 'Must not break UTF-16 surrogate pairs');
      }
    });
  });

  // (Suite 7 removed along with AudioPlayerDriver)

  describe('8. Language Detection Boundaries & BCP-47 Extensions', () => {
    it('counts only non-whitespace alphabetic chars in per-paragraph 40-char threshold', async () => {
      const spaced21Alpha = 'a '.repeat(20) + 'b'; // 21 letters + 20 spaces = 41 raw chars
      const exact40Alpha = 'é'.repeat(40);
      let testedBlocks: string[] = [];

      const res = await detectDocumentAndBlockLanguages(
        [
          { kind: 'p', text: 'This English intro establishes the document primary language reliably.' },
          { kind: 'p', text: spaced21Alpha },
          { kind: 'p', text: exact40Alpha },
        ],
        'en-US',
        {
          perParagraph: true,
          detectFn: async (text) => {
            testedBlocks.push(text);
            if (text === exact40Alpha) {
              return { isReliable: true, languages: [{ language: 'fr', percentage: 95 }] };
            }
            if (text === spaced21Alpha) {
              return { isReliable: true, languages: [{ language: 'de', percentage: 95 }] };
            }
            return { isReliable: true, languages: [{ language: 'en', percentage: 98 }] };
          },
        },
      );

      assert.equal('blk_1' in res.blockLanguages, false);
      assert.equal(res.blockLanguages['blk_2'], 'fr');
      assert.equal(testedBlocks.includes(spaced21Alpha), false);
    });

    it('preserves valid BCP-47 -u-, -t-, and -x- singleton extension subtags while rejecting malformed dangling ones', () => {
      assert.equal(normalizeBcp47('en_US_x_twain'), 'en-US-x-twain');
      assert.equal(normalizeBcp47('en-US-u-ca-gregory'), 'en-US-u-ca-gregory');
      assert.equal(normalizeBcp47('ja-JP-t-en-i0-und'), 'ja-JP-t-en-i0-und');
      assert.equal(normalizeBcp47('en-US-x-'), '');
      assert.equal(normalizeBcp47('en-US-u-a'), '');
    });
  });

  describe('9. Injected Extraction Routing & UI Override Clearing', () => {
    it("routes mode: 'article' on PDF and Google Docs pages to PDF and Google Docs extractors", async () => {
      // PDF tab with mode: 'article'
      const pdfDom = new JSDOM('<!doctype html><html><head><title>Doc.pdf</title></head><body><embed type="application/pdf" src="https://example.com/doc.pdf"></body></html>');
      let fetchedUrl = '';
      const pdfPayload = await runPageExtraction({
        mode: 'article',
        doc: pdfDom.window.document,
        url: 'https://example.com/doc.pdf',
        fetchImpl: (async (u: RequestInfo | URL) => {
          fetchedUrl = String(u);
          return new Response(new Uint8Array([0x25, 0x50, 0x44, 0x46]), { status: 200 });
        }) as typeof fetch,
      });
      assert.equal(fetchedUrl, 'https://example.com/doc.pdf');
      assert.equal(pdfPayload.kind, 'pdf_bytes');

      // Google Docs tab with mode: 'article'
      const gdocsDom = new JSDOM('<!doctype html><html><head><title>Spec - Google Docs</title></head><body></body></html>');
      const gdocsPayload = await runPageExtraction({
        mode: 'article',
        doc: gdocsDom.window.document,
        url: 'https://docs.google.com/document/d/testdoc123/edit',
        fetchImpl: (async (u: RequestInfo | URL) => {
          if (String(u).includes('/export?format=html')) {
            return new Response(
              '<html><body><div class="doc-content"><p class="title">Spec Title</p><p>Body paragraph.</p></div></body></html>',
              { status: 200, headers: { 'Content-Type': 'text/html' } },
            );
          }
          return new Response('Not found', { status: 404 });
        }) as typeof fetch,
      });
      assert.equal(gdocsPayload.kind, 'blocks');
      if (gdocsPayload.kind === 'blocks') {
        assert.equal(gdocsPayload.sourceType, 'gdocs');
        assert.equal(gdocsPayload.blocks[0].text, 'Spec Title');
      }
    });

    it('clears inherited base-language voice override when switching a regional tag back to Automatic', () => {
      const cleared = clearVoiceOverrideForLanguage(
        { en: 'en-US-Neural2-F', 'fr-FR': 'fr-FR-Neural2-A' },
        'en-US',
        'automatic',
      );
      assert.deepEqual(cleared, { 'fr-FR': 'fr-FR-Neural2-A' });

      const exactOnly = clearVoiceOverrideForLanguage(
        { 'en-US': 'en-US-Neural2-F', en: 'en-US-Standard-A' },
        'en-US',
        'automatic',
      );
      assert.deepEqual(exactOnly, { en: 'en-US-Standard-A' });

      const fullReset = clearVoiceOverrideForLanguage(
        { 'en-US': 'en-US-Neural2-F', en: 'en-US-Standard-A' },
        'en-US',
        'reset',
      );
      assert.deepEqual(fullReset, {});
    });
  });

  describe('10. R1/R2: Nested Shadow DOM (>250 roots), Slot Forwarding, Collapsed Headings & Highlighter', () => {
    it('extracts and resolves cross-root Light<->Shadow selections across >250 shadow roots and nested <slot> forwarding', () => {
      const dom = new JSDOM(
        '<!doctype html><html><head><title>Skills Test</title></head><body>' +
          '<div id="chrome"></div>' +
          '<div id="main">' +
          '<p id="light-start">Light Start Sentence.</p>' +
          '<x-outer id="outer"><h2 slot="head">Slotted Heading</h2><p slot="body">Slotted body paragraph.</p></x-outer>' +
          '<x-deep id="deep"></x-deep>' +
          '<p id="light-end">Light End Sentence.</p>' +
          '</div></body></html>',
        { url: 'https://skills.google/test' },
      );
      const doc = dom.window.document;
      const chromeDiv = doc.getElementById('chrome')!;
      for (let i = 0; i < 300; i += 1) {
        const el = doc.createElement('x-nav-item');
        const sr = el.attachShadow({ mode: 'open' });
        sr.innerHTML = `<span>Nav ${i}</span>`;
        chromeDiv.appendChild(el);
      }

      const outer = doc.getElementById('outer')!;
      const outerSr = outer.attachShadow({ mode: 'open' });
      outerSr.innerHTML =
        '<div class="card"><h1 id="outer-h1">Outer Shadow Title</h1>' +
        '<x-inner id="inner"><slot name="head" slot="inner-head"></slot><slot name="body" slot="inner-body"></slot></x-inner></div>';
      const inner = outerSr.getElementById('inner')!;
      const innerSr = inner.attachShadow({ mode: 'open' });
      innerSr.innerHTML =
        '<div class="inner-box"><slot name="inner-head"></slot><slot name="inner-body"></slot><p id="inner-p">Inner shadow paragraph.</p></div>';

      let curEl: Element = doc.getElementById('deep')!;
      let deepestSr: ShadowRoot | null = null;
      for (let d = 0; d < 6; d += 1) {
        const sr = curEl.attachShadow({ mode: 'open' });
        if (d < 5) {
          sr.innerHTML = `<x-level-${d}></x-level-${d}>`;
          curEl = sr.firstElementChild!;
        } else {
          sr.innerHTML =
            '<h3 id="deep-h3">Deep Shadow Heading</h3><p id="deep-p">Deep shadow paragraph text.</p>';
          deepestSr = sr;
        }
      }

      const lightStartText = doc.getElementById('light-start')!.firstChild!;
      const deepPText = deepestSr!.getElementById('deep-p')!.firstChild!;
      const outerH1Text = outerSr.getElementById('outer-h1')!.firstChild!;
      const lightEndText = doc.getElementById('light-end')!.firstChild!;

      let activeRange: Record<string, unknown> | null = null;
      (dom.window as unknown as { getSelection: () => unknown }).getSelection = () => ({
        rangeCount: 0,
        isCollapsed: true,
        toString: () => '',
        getComposedRanges: (opts?: { shadowRoots?: ShadowRoot[] }) => {
          const passed = opts?.shadowRoots ?? [];
          if (!passed.includes(deepestSr!) || !passed.includes(outerSr) || !passed.includes(innerSr)) {
            return [];
          }
          return activeRange ? [activeRange] : [];
        },
      });

      // Light -> Deep Shadow
      activeRange = {
        startContainer: lightStartText,
        startOffset: 0,
        endContainer: deepPText,
        endOffset: deepPText.textContent!.length,
        collapsed: false,
      };
      const selA = extractSelection(doc, 'https://skills.google/test');
      assert.deepEqual(
        selA.blocks.map((b) => `${b.kind}:${b.text}`),
        [
          'p:Light Start Sentence.',
          'h1:Outer Shadow Title',
          'h2:Slotted Heading',
          'p:Slotted body paragraph.',
          'p:Inner shadow paragraph.',
          'h3:Deep Shadow Heading',
          'p:Deep shadow paragraph text.',
        ],
      );
      const rangesA = resolveHighlightableSelectionRanges(doc);
      assert.equal(rangesA.length, 5);
      assert.equal(rangesA.every((r) => !r.collapsed && r.toString().length > 0), true);

      // Shadow -> Light
      activeRange = {
        startContainer: outerH1Text,
        startOffset: 0,
        endContainer: lightEndText,
        endOffset: lightEndText.textContent!.length,
        collapsed: false,
      };
      const selB = extractSelection(doc, 'https://skills.google/test');
      assert.equal(selB.blocks[0].kind, 'h1');
      assert.equal(selB.blocks.at(-1)?.text, 'Light End Sentence.');
      const rangesB = resolveHighlightableSelectionRanges(doc);
      assert.equal(rangesB.length, 5);
    });

    it('preserves per-root highlight ranges when named <slot> reorders Light DOM nodes out of DOM order', () => {
      const dom = new JSDOM(
        '<!doctype html><html><body><x-card id="c">' +
          '<p slot="body">Body first in light DOM.</p>' +
          '<h2 slot="head">Head second in light DOM</h2>' +
          '</x-card></body></html>',
      );
      const doc = dom.window.document;
      const card = doc.getElementById('c')!;
      const sr = card.attachShadow({ mode: 'open' });
      sr.innerHTML =
        '<div class="wrap"><h1 id="sh1">Shadow Header</h1><slot name="head"></slot><slot name="body"></slot></div>';

      const sh1Text = sr.getElementById('sh1')!.firstChild!;
      const bodyText = card.querySelector('p')!.firstChild!;
      (dom.window as unknown as { getSelection: () => unknown }).getSelection = () => ({
        rangeCount: 0,
        isCollapsed: true,
        toString: () => '',
        getComposedRanges: () => [
          {
            startContainer: sh1Text,
            startOffset: 0,
            endContainer: bodyText,
            endOffset: bodyText.textContent!.length,
            collapsed: false,
          },
        ],
      });

      const sel = extractSelection(doc, 'https://skills.google/slot-order');
      assert.deepEqual(
        sel.blocks.map((b) => `${b.kind}:${b.text}`),
        [
          'h1:Shadow Header',
          'h2:Head second in light DOM',
          'p:Body first in light DOM.',
        ],
      );

      const resolvedRanges = resolveHighlightableSelectionRanges(doc);
      const joinedRangeText = resolvedRanges.map((r) => r.toString()).join(' ');
      assert.ok(
        joinedRangeText.includes('Head second in light DOM') &&
          joinedRangeText.includes('Body first in light DOM.'),
        `Expected highlightable ranges to cover both slot-reordered light nodes, got: ${JSON.stringify(resolvedRanges.map((r) => r.toString()))}`,
      );

      const indexed = indexElementText(doc, card);
      const indexedRangeText = indexed.fullRanges.map((r) => r.toString()).join(' ');
      assert.ok(
        indexedRangeText.includes('Head second in light DOM') &&
          indexedRangeText.includes('Body first in light DOM.'),
        `Expected indexElementText fullRanges to cover both slot-reordered light nodes, got: ${JSON.stringify(indexed.fullRanges.map((r) => r.toString()))}`,
      );
    });

    it('promotes skills.google headings in DOM wrappers and collapsed single-line selectionText while avoiding false positives', () => {
      // DOM wrappers (<p><strong>Title</strong></p>, class-inferred, unsemantic <div>)
      const dom = new JSDOM(`<!doctype html><html><body>
        <div id="sel-root">
          <div class="wrapper-a"><p><strong>Section Alpha</strong></p></div>
          <div class="wrapper-b"><p>This body paragraph follows a bold heading inside a sibling wrapper.</p></div>
          <div class="wrapper-c"><div class="ql-headline-medium">Class Inferred Heading</div></div>
          <div class="wrapper-d"><p>Follow-up paragraph under class-inferred heading.</p></div>
        </div>
        <div id="unsemantic-root">
          <div>Unsemantic Heading</div>
          <div>This paragraph follows an unsemantic div heading cleanly.</div>
        </div>
      </body></html>`);
      const doc = dom.window.document;
      const selObj = doc.defaultView!.getSelection()!;
      const r1 = doc.createRange();
      r1.selectNodeContents(doc.getElementById('sel-root')!);
      selObj.removeAllRanges();
      selObj.addRange(r1);
      assert.deepEqual(
        extractSelection(doc, 'https://skills.google/doc').blocks.map((b) => `${b.kind}:${b.text}`),
        [
          'h3:Section Alpha',
          'p:This body paragraph follows a bold heading inside a sibling wrapper.',
          'h3:Class Inferred Heading',
          'p:Follow-up paragraph under class-inferred heading.',
        ],
      );

      const r2 = doc.createRange();
      r2.selectNodeContents(doc.getElementById('unsemantic-root')!);
      selObj.removeAllRanges();
      selObj.addRange(r2);
      assert.deepEqual(
        extractSelection(doc, 'https://skills.google/doc').blocks.map((b) => `${b.kind}:${b.text}`),
        [
          'h2:Unsemantic Heading',
          'p:This paragraph follows an unsemantic div heading cleanly.',
        ],
      );

      // Collapsed single-line positive cases
      assert.deepEqual(
        splitPlainSelectionToBlocks(
          'Introduction to AI Agents An AI agent is an autonomous software system that perceives its environment and acts.',
        ).map((b) => `${b.kind}:${b.text}`),
        [
          'h2:Introduction to AI Agents',
          'p:An AI agent is an autonomous software system that perceives its environment and acts.',
        ],
      );
      assert.deepEqual(
        splitPlainSelectionToBlocks(
          'AI Agents vs. traditional chatbots Traditional chatbots follow predefined rules and decision trees.',
        ).map((b) => `${b.kind}:${b.text}`),
        [
          'h2:AI Agents vs. traditional chatbots',
          'p:Traditional chatbots follow predefined rules and decision trees.',
        ],
      );
      assert.deepEqual(
        splitPlainSelectionToBlocks(
          'Defining AI Agents Watch this video to learn how AI agents differ from standard assistants.',
        ).map((b) => `${b.kind}:${b.text}`),
        [
          'h2:Defining AI Agents',
          'p:Watch this video to learn how AI agents differ from standard assistants.',
        ],
      );

      // False-positive rejections + colon lead-in preservation
      for (const prose of [
        'Dr. Smith met Prof. J. R. R. Tolkien in Oxford.',
        'Alice met Bob In Paris.',
        'U.S. vs. China trade talks continue today.',
        'HTTP 2.0 vs. HTTP 3.0 Modern browsers negotiate QUIC transport when supported.',
      ]) {
        const blocks = splitPlainSelectionToBlocks(prose);
        assert.equal(blocks.length, 1, `Expected single p block for "${prose}"`);
        assert.equal(blocks[0].kind, 'p');
      }

      const colonLeadIn = splitPlainSelectionToBlocks(
        'Looker Studio quickstart\nIn this tutorial, you learn how to:',
      );
      assert.deepEqual(
        colonLeadIn.map((b) => `${b.kind}:${b.text}`),
        ['p:Looker Studio quickstart', 'p:In this tutorial, you learn how to:'],
      );
    });

    it('highlights cross-root chunks cleanly, preserves pre-existing adoptedStyleSheets on clear(), and emits longer heading pauses', () => {
      const dom = new JSDOM(
        '<!doctype html><html><body><div id="article">' +
          '<h1 id="lh1">Light Main Title</h1>' +
          '<x-box id="box"></x-box>' +
          '<p id="lp2">Trailing light paragraph sentence one. Trailing light paragraph sentence two.</p>' +
          '</div></body></html>',
      );
      const doc = dom.window.document;
      const win = dom.window as unknown as Window;

      class FakeCSSStyleSheet {
        cssText = '';
        replaceSync(text: string) {
          this.cssText = text;
        }
      }
      (win as unknown as { CSSStyleSheet: typeof FakeCSSStyleSheet }).CSSStyleSheet =
        FakeCSSStyleSheet;
      const preExisting = new FakeCSSStyleSheet();

      const box = doc.getElementById('box')!;
      const sr = box.attachShadow({ mode: 'open' });
      (sr as unknown as { adoptedStyleSheets: FakeCSSStyleSheet[] }).adoptedStyleSheets = [
        preExisting,
      ];
      sr.innerHTML =
        '<h2 id="sh2">Shadow Subheading</h2><p id="sp1">Shadow body sentence one. Shadow body sentence two.</p>';

      const highlightRegistry = new Map<string, { ranges: Range[]; priority?: number }>();
      class FakeHighlight {
        ranges: Range[];
        priority?: number;
        constructor(...ranges: Range[]) {
          this.ranges = ranges;
        }
      }

      const h1Text = doc.getElementById('lh1')!.firstChild!;
      const lp2Text = doc.getElementById('lp2')!.firstChild!;
      let selCleared = false;
      (win as unknown as { getSelection: () => unknown }).getSelection = () => ({
        rangeCount: 0,
        isCollapsed: true,
        toString: () => '',
        getComposedRanges: () =>
          selCleared
            ? []
            : [
                {
                  startContainer: h1Text,
                  startOffset: 0,
                  endContainer: lp2Text,
                  endOffset: lp2Text.textContent!.length,
                  collapsed: false,
                },
              ],
        removeAllRanges: () => {
          selCleared = true;
        },
      });

      const sel = extractSelection(doc, 'https://skills.google/doc');
      const resolvedRanges = resolveHighlightableSelectionRanges(doc);
      const docModel = buildDocumentModel({
        docId: 'doc_r2_hl',
        title: sel.title,
        url: 'https://skills.google/doc',
        sourceType: 'selection',
        blocks: sel.blocks,
        primaryLanguage: {
          language: 'en-US',
          baseLanguage: 'en',
          source: 'chrome-i18n',
          confidence: 99,
          isReliable: true,
        },
      });

      // Verify spoken pause & utterance formatting on headings vs paragraphs
      const h1Chunk = docModel.chunks.find((c) => c.blockKind === 'h1')!;
      const h2Chunk = docModel.chunks.find((c) => c.blockKind === 'h2')!;
      const pMidChunk = docModel.chunks.find((c) => c.blockKind === 'p' && !c.isBlockEnd)!;
      const pEndChunk = docModel.chunks.find((c) => c.blockKind === 'p' && c.isBlockEnd)!;
      assert.ok(h1Chunk.prosody.pauseAfterMs > pEndChunk.prosody.pauseAfterMs);
      assert.ok(h2Chunk.prosody.pauseAfterMs > pEndChunk.prosody.pauseAfterMs);
      assert.ok(h2Chunk.prosody.pauseAfterMs > pMidChunk.prosody.pauseAfterMs);
      assert.equal(formatUtteranceTextForSpeech(h1Chunk), 'Light Main Title.');
      assert.equal(formatUtteranceTextForSpeech(h2Chunk), 'Shadow Subheading.');

      const beforeBodyHtml = doc.body.innerHTML;
      const beforeShadowHtml = sr.innerHTML;

      const highlighter = createPageHighlighter({
        doc,
        win,
        highlightCtor: FakeHighlight as unknown as new (...ranges: Range[]) => FakeHighlight,
        highlights: highlightRegistry as unknown as NonNullable<
          Parameters<typeof createPageHighlighter>[0]
        >['highlights'],
      });

      highlighter.prepareSelectionSession(sel.blocks, win.getSelection(), resolvedRanges);
      const sheets = (sr as unknown as { adoptedStyleSheets: FakeCSSStyleSheet[] })
        .adoptedStyleSheets;
      assert.equal(sheets.length, 2);

      for (const chunk of docModel.chunks) {
        const block = docModel.blocks[chunk.blockIndex];
        highlighter.highlightChunk({
          target: 'content',
          type: 'CR_HIGHLIGHT_CHUNK',
          docId: docModel.docId,
          blockIndex: chunk.blockIndex,
          blockText: block.text,
          blockKind: block.kind,
          chunkIndex: chunk.index,
          chunkText: chunk.text,
          chunkStartInBlock: block.text.indexOf(chunk.text),
          chunkOccurrenceInBlock: 0,
          autoScroll: false,
        });
        assert.ok((highlightRegistry.get(PAGE_HIGHLIGHT_BLOCK_NAME)?.ranges.length ?? 0) > 0);
        assert.ok((highlightRegistry.get(PAGE_HIGHLIGHT_CHUNK_NAME)?.ranges.length ?? 0) > 0);
        assert.equal(sheets.length, 2, 'Must not append duplicate adoptedStyleSheets');
      }
      assert.equal(selCleared, true);

      highlighter.prepareArticleSession(sel.blocks);
      assert.equal(
        (sr as unknown as { adoptedStyleSheets: FakeCSSStyleSheet[] }).adoptedStyleSheets.length,
        2,
      );
      highlighter.clear();
      assert.deepEqual(
        (sr as unknown as { adoptedStyleSheets: FakeCSSStyleSheet[] }).adoptedStyleSheets,
        [preExisting],
      );
      assert.equal(highlightRegistry.size, 0);
      assert.equal(doc.body.innerHTML, beforeBodyHtml);
      assert.equal(sr.innerHTML, beforeShadowHtml);
    });
  });

  describe('11. R3 Frame Routing Matrix & R4 VerifyDist Fixture Compatibility', () => {
    function makeSwHarness(
      executeScriptImpl: (inj: {
        target: { tabId: number; allFrames?: boolean; frameIds?: number[] };
        files?: string[];
      }) => Promise<Array<{ frameId?: number; result?: unknown }>>,
      tabUrl: string | null = 'https://example.com/page',
    ) {
      const insertedCss: Array<{ target: { tabId: number; frameIds?: number[] } }> = [];
      const sentMessages: Array<{ tabId: number; msg: unknown; opts?: { frameId?: number } }> = [];
      const sw = createServiceWorkerController({
        tabs: {
          query: async () => [{ id: 1, windowId: 10, ...(tabUrl !== null ? { url: tabUrl } : {}), title: 'Test' }],
          sendMessage: async (tabId, msg, opts) => {
            sentMessages.push({ tabId, msg, opts });
          },
        },
        scripting: {
          executeScript: executeScriptImpl as NonNullable<
            NonNullable<Parameters<typeof createServiceWorkerController>[0]>['scripting']
          >['executeScript'],
          insertCSS: async (inj) => {
            insertedCss.push(inj);
          },
          removeCSS: async () => {},
        },
        offscreen: { createDocument: async () => {} },
        runtime: { getContexts: async () => [{ contextType: 'OFFSCREEN_DOCUMENT' }] },
        sendOffscreenMessage: async (msg) => {
          if (msg.type === 'OFFSCREEN_LOAD_DOC') {
            return {
              ok: true,
              state: {
                docId: msg.document.docId,
                status: 'playing',
                activeEngine: 'web-speech',
                currentChunkIndex: 0,
                totalChunks: msg.document.chunks.length,
                currentBlockId: msg.document.chunks[0]?.blockId ?? null,
                currentChunkLang: 'en-US',
                currentVoiceId: null,
                speed: 1,
                progressPercent: 0,
                elapsedMs: 0,
                remainingMs: 500,
                errorMessage: null,
              },
            };
          }
          return { ok: false, error: 'unexpected' };
        },
      });
      return { sw, insertedCss, sentMessages };
    }

    it('handles CMD_EXTRACT_ACTIVE_TAB selection across frame 0, accessible subframe, partial cross-origin failure, and UNKNOWN vs EMPTY_CONTENT', async () => {
      // (a) frame 0
      const a = makeSwHarness(async (inj) =>
        inj.files
          ? []
          : [
              { frameId: 0, result: { kind: 'blocks', sourceType: 'selection', title: 'T', url: 'https://example.com', blocks: [{ kind: 'p', text: 'Main selection.' }] } },
              { frameId: 2, result: { kind: 'error', errorCode: 'EMPTY_CONTENT', message: 'Empty' } },
            ],
      );
      const resA = await a.sw.handleMessage({ target: 'background', type: 'CMD_EXTRACT_ACTIVE_TAB', mode: 'selection' });
      assert.equal(resA.ok, true);
      if (resA.ok && 'snapshot' in resA) {
        assert.equal(resA.snapshot.extractionNotice, null);
        assert.deepEqual(a.insertedCss[0].target.frameIds, [0]);
      }

      // (b) accessible subframe > 0
      const b = makeSwHarness(async (inj) =>
        inj.files
          ? []
          : [
              { frameId: 0, result: { kind: 'error', errorCode: 'EMPTY_CONTENT', message: 'Empty' } },
              { frameId: 7, result: { kind: 'blocks', sourceType: 'selection', title: 'Sub', url: 'https://example.com/sub', blocks: [{ kind: 'h2', headingLevel: 2, text: 'Subheading' }, { kind: 'p', text: 'Subframe body.' }] } },
            ],
      );
      const resB = await b.sw.handleMessage({ target: 'background', type: 'CMD_EXTRACT_ACTIVE_TAB', mode: 'selection' });
      assert.equal(resB.ok, true);
      if (resB.ok && 'snapshot' in resB) {
        assert.equal(resB.snapshot.extractionNotice, null);
        assert.deepEqual(b.insertedCss[0].target.frameIds, [7]);
        assert.equal(b.sentMessages[0].opts?.frameId, 7);
      }

      // (c) allFrames throws on unrelated cross-origin iframe while frame 0 has selection -> notice === null
      const c = makeSwHarness(async (inj) => {
        if (inj.target.allFrames) {
          throw new Error('Cannot access contents of url "https://other.example/frame".');
        }
        return inj.files
          ? []
          : [{ frameId: 0, result: { kind: 'blocks', sourceType: 'selection', title: 'T', url: 'https://example.com', blocks: [{ kind: 'p', text: 'Main selection.' }] } }];
      });
      const resC = await c.sw.handleMessage({ target: 'background', type: 'CMD_EXTRACT_ACTIVE_TAB', mode: 'selection' });
      assert.equal(resC.ok, true);
      if (resC.ok && 'snapshot' in resC) {
        assert.equal(resC.snapshot.extractionNotice, null);
        assert.equal(resC.snapshot.extractionError, null);
      }

      // (d) allFrames throws & frame 0 returns EMPTY_CONTENT -> ACTIVE_TAB_REQUIRED
      const d = makeSwHarness(async (inj) => {
        if (inj.target.allFrames) {
          throw new Error('Cannot access contents of url "https://other.example/frame".');
        }
        return inj.files
          ? []
          : [{ frameId: 0, result: { kind: 'error', errorCode: 'EMPTY_CONTENT', message: 'Empty' } }];
      });
      const resD = await d.sw.handleMessage({ target: 'background', type: 'CMD_EXTRACT_ACTIVE_TAB', mode: 'selection' });
      assert.equal(resD.ok, true);
      if (resD.ok && 'snapshot' in resD) {
        assert.equal(resD.snapshot.extractionError?.code, 'ACTIVE_TAB_REQUIRED');
      }

      // (e) UNKNOWN from dead subframe alongside EMPTY_CONTENT (with and without frame 0)
      for (const frames of [
        [
          { frameId: 2, result: { kind: 'error' as const, errorCode: 'UNKNOWN' as const, message: 'Content extractor failed to register.' } },
          { frameId: 0, result: { kind: 'error' as const, errorCode: 'EMPTY_CONTENT' as const, message: 'Empty' } },
        ],
        [
          { frameId: 2, result: { kind: 'error' as const, errorCode: 'UNKNOWN' as const, message: 'Content extractor failed to register.' } },
          { frameId: 3, result: { kind: 'error' as const, errorCode: 'EMPTY_CONTENT' as const, message: 'Empty' } },
        ],
      ]) {
        const e = makeSwHarness(async (inj) => (inj.files ? [] : frames));
        const resE = await e.sw.handleMessage({ target: 'background', type: 'CMD_EXTRACT_ACTIVE_TAB', mode: 'selection' });
        assert.equal(resE.ok, true);
        if (resE.ok && 'snapshot' in resE) {
          assert.equal(resE.snapshot.extractionError?.code, 'EMPTY_CONTENT');
        }
      }
    });

    it('guards frameId > 0 permission fallback against stale main-frame selections (<24 & >=24 chars) and preserves single-target tabUrl===undefined error', async () => {
      for (const [selText, frame0Text, expectNotice, expectFirstWord] of [
        ['Introduction to AI Agents. An AI agent perceives its environment.', 'Completely unrelated main frame stale text.', true, 'Introduction'],
        ['Short Title', 'Short Title', false, 'Short'],
        ['Short Title', 'Short Title Plus Extra Unrelated Stale Words', true, 'Short'],
      ] as const) {
        const h = makeSwHarness(async (inj) => {
          if (inj.target.frameIds?.[0] === 5) {
            throw new Error('Cannot access contents of url "https://other.example/frame".');
          }
          return inj.files
            ? []
            : [{ frameId: 0, result: { kind: 'blocks', sourceType: 'selection', title: 'Main', url: 'https://example.com', blocks: [{ kind: 'p', text: frame0Text }] } }];
        });
        const snap = await h.sw.handleContextMenuClicked(
          { menuItemId: 'cr-read-selection', frameId: 5, selectionText: selText },
          { id: 1, url: 'https://example.com', title: 'Main' },
        );
        assert.equal(Boolean(snap.extractionNotice), expectNotice);
        assert.ok(snap.document?.blocks[0].text.includes(expectFirstWord));
      }

      const targets: Array<{ tabId: number; allFrames?: boolean; frameIds?: number[] }> = [];
      const u = makeSwHarness(async (inj) => {
        targets.push(inj.target);
        throw new Error('Cannot access contents of url "https://example.com".');
      }, null);
      const resU = await u.sw.handleMessage({ target: 'background', type: 'CMD_EXTRACT_ACTIVE_TAB', mode: 'selection' });
      assert.equal(targets.length, 1);
      assert.equal(resU.ok, true);
      if (resU.ok && 'snapshot' in resU) {
        assert.equal(resU.snapshot.extractionError?.code, 'ACTIVE_TAB_REQUIRED');
      }
    });

    it('keeps verifyDist compatible with minimal fixtures without package.json while rejecting mismatched #app-version', () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-verify-reg-'));
      try {
        fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
        fs.mkdirSync(path.join(tmpDir, 'dist'), { recursive: true });
        const minimalManifest = {
          manifest_version: 3,
          name: 'Chrome Reader',
          version: '1.1.2',
          description: 'Test extension',
          permissions: ['activeTab', 'scripting', 'storage', 'sidePanel', 'offscreen', 'contextMenus'],
        };
        fs.writeFileSync(path.join(tmpDir, 'src', 'manifest.json'), JSON.stringify(minimalManifest));
        fs.writeFileSync(path.join(tmpDir, 'dist', 'manifest.json'), JSON.stringify(minimalManifest));
        assert.equal(verifyDist({ allowMissingEntrypoints: true, rootDir: tmpDir, throwOnError: false }).ok, true);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe('12. skills.google <ql-iframe> Shadow-DOM Iframe & Selection Retry Regression', () => {
    it('guides on <ql-iframe> Shadow-DOM iframe empty selection and preserves selection mode on Retry Selection', async () => {
      const qlUrl =
        'https://www.skills.google/paths/4525/course_templates/1504/documents/689350';
      const qlDom = new JSDOM(
        `<!doctype html><html><body><main>
          <h1>Authentication and authorization for AI Agents</h1>
          <p>Main page summary outside the embedded lesson frame.</p>
          <ql-iframe id="ql-lesson"></ql-iframe>
        </main></body></html>`,
        { url: qlUrl },
      );
      const qlDoc = qlDom.window.document;
      assert.equal(qlDoc.querySelectorAll('iframe').length, 0);

      const qlHost = qlDoc.getElementById('ql-lesson')!;
      const qlShadow = qlHost.attachShadow({ mode: 'open' });
      qlShadow.innerHTML =
        '<div class="ql-frame-host"><iframe src="https://storage.googleapis.com/cloud-training/lesson.html"></iframe></div>';

      assert.equal(hasEmbeddedIframeInComposedTree(qlDoc), true);

      const extractErr = await runPageExtraction({
        mode: 'selection',
        doc: qlDoc,
        url: qlUrl,
      });
      assert.equal(extractErr.kind, 'error');
      if (extractErr.kind !== 'error') {
        return;
      }
      assert.equal(extractErr.errorCode, 'EMPTY_CONTENT');
      assert.match(extractErr.message, /embedded frame/i);
      assert.match(extractErr.message, /Read selected text aloud/);

      const selectionCard = formatErrorCard(
        extractErr.errorCode,
        extractErr.message,
        extractErr.url,
        { mode: 'selection' },
      );
      assert.deepEqual(selectionCard.actions, [
        { id: 'paste', label: 'Paste Text Instead', primary: true },
        { id: 'retry-selection', label: 'Retry Selection' },
      ]);
      const selectionScopedCardNoOpts = formatErrorCard(
        extractErr.errorCode,
        extractErr.message,
        extractErr.url,
      );
      assert.equal(selectionScopedCardNoOpts.actions[1]?.id, 'retry-selection');
      assert.equal(
        formatErrorCard('EMPTY_CONTENT', 'No readable article text could be extracted from this page.')
          .actions[1]?.id,
        'retry-article',
      );

      // Side Panel DOM integration: Selection -> <ql-iframe> EMPTY_CONTENT -> Retry Selection keeps mode: 'selection'
      const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
      const srcSidepanelPath = path.join(rootDir, 'src', 'sidepanel', 'sidepanel.ts');
      const srcUiStatePath = path.join(rootDir, 'src', 'sidepanel', 'ui-state.ts');
      const distSidepanelPath = path.join(rootDir, 'dist', 'sidepanel', 'sidepanel.js');
      if (
        !fs.existsSync(distSidepanelPath) ||
        fs.statSync(srcSidepanelPath).mtimeMs > fs.statSync(distSidepanelPath).mtimeMs ||
        fs.statSync(srcUiStatePath).mtimeMs > fs.statSync(distSidepanelPath).mtimeMs
      ) {
        await buildExtension();
      }

      const html = fs.readFileSync(
        path.join(rootDir, 'src', 'sidepanel', 'sidepanel.html'),
        'utf8',
      );
      const spDom = new JSDOM(html, {
        url: 'chrome-extension://test-ext/sidepanel/sidepanel.html',
      });
      const storage = createMemoryStorage({
        chrome_reader_settings_v1: { ...DEFAULT_SETTINGS, theme: 'light' },
      });
      const extractCalls: string[] = [];
      const emptyPlayback: PlaybackState = {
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

      const prevGlobals: Record<string, unknown> = {
        window: (globalThis as Record<string, unknown>).window,
        document: (globalThis as Record<string, unknown>).document,
        HTMLElement: (globalThis as Record<string, unknown>).HTMLElement,
        DOMMatrix: (globalThis as Record<string, unknown>).DOMMatrix,
        chrome: (globalThis as Record<string, unknown>).chrome,
      };

      try {
        (globalThis as Record<string, unknown>).DOMMatrix = class {};
        (globalThis as Record<string, unknown>).window = spDom.window;
        (globalThis as Record<string, unknown>).document = spDom.window.document;
        (globalThis as Record<string, unknown>).HTMLElement = spDom.window.HTMLElement;
        (globalThis as Record<string, unknown>).chrome = {
          storage: { local: storage, onChanged: { addListener: () => {} } },
          i18n: {
            detectLanguage: async () => ({
              isReliable: true,
              languages: [{ language: 'en', percentage: 99 }],
            }),
          },
          windows: { getCurrent: async () => ({ id: 95 }) },
          runtime: {
            getURL: (rel: string) => `chrome-extension://test-ext/${rel}`,
            onMessage: { addListener: () => {} },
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
                extractCalls.push(String(msg.mode));
                return {
                  ok: true,
                  snapshot: {
                    document: null,
                    playback: emptyPlayback,
                    isExtracting: false,
                    extractionError: {
                      code: extractErr.errorCode,
                      message: extractErr.message,
                      url: extractErr.url,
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

        await import(`${distSidepanelPath}?test=${Date.now()}_acc_ql`);
        await delay(30);

        const spDoc = spDom.window.document;
        spDoc.getElementById('btn-read-selection')!.click();
        await delay(20);
        assert.deepEqual(extractCalls, ['selection']);

        const retrySelBtn = Array.from(
          spDoc.querySelectorAll<HTMLButtonElement>('#error-actions button'),
        ).find((b) => b.textContent === 'Retry Selection');
        assert.ok(retrySelBtn, 'Expected Retry Selection button on <ql-iframe> error card');
        assert.equal(
          Array.from(spDoc.querySelectorAll<HTMLButtonElement>('#error-actions button')).some(
            (b) => b.textContent === 'Retry Article',
          ),
          false,
        );

        retrySelBtn.click();
        await delay(20);
        assert.deepEqual(extractCalls, ['selection', 'selection']);

        // Subsequent empty paste clears stale selection mode
        (spDoc.getElementById('paste-textarea') as HTMLTextAreaElement).value = '';
        spDoc.getElementById('btn-read-pasted')!.click();
        await delay(20);
        const retryArtBtn = Array.from(
          spDoc.querySelectorAll<HTMLButtonElement>('#error-actions button'),
        ).find((b) => b.textContent === 'Retry Article');
        assert.ok(retryArtBtn, 'Expected Retry Article after empty paste');
      } finally {
        spDom.window.close();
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
});
