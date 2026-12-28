import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildExtension } from '../../scripts/build.mjs';
import { buildDocumentModel } from '../../src/parsing/prosody-builder.js';
import { decodeBase64ToBytes } from '../../src/shared/base64.js';
import { DEFAULT_SETTINGS } from '../../src/shared/constants.js';
import type {
  DocumentModel,
  PlaybackState,
  SpeechChunk,
  VoiceInfo,
} from '../../src/shared/types.js';
import { SpeechEngine } from '../../src/tts/speech-engine.js';
import type {
  PlaybackResult,
  WebSpeechDriverLike,
} from '../../src/tts/tts-types.js';
import {
  WebSpeechDriver,
  formatUtteranceTextForSpeech,
  type SpeechSynthesisLike,
  type SpeechSynthesisUtteranceLike,
  type SpeechSynthesisVoiceLike,
} from '../../src/tts/web-speech-driver.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '../..');

function makeSampleDoc(opts: {
  lang?: string;
  blockLanguages?: Record<string, string>;
} = {}): DocumentModel {
  const lang = opts.lang ?? 'en-US';
  return buildDocumentModel({
    docId: 'doc_test_1',
    title: 'Web Speech Test Article',
    url: 'https://example.com/article',
    sourceType: 'article',
    primaryLanguage: {
      language: lang,
      baseLanguage: lang.split('-')[0],
      source: 'chrome-i18n',
      confidence: 99,
      isReliable: true,
    },
    blockLanguages: opts.blockLanguages,
    blocks: [
      { kind: 'h1', text: 'Introduction to Neural Speech' },
      {
        kind: 'p',
        text: 'First sentence of paragraph one. Second sentence of paragraph one.',
      },
      {
        kind: 'blockquote',
        text: 'Quoted wisdom deserves thoughtful pacing.',
      },
      {
        kind: 'p',
        text: 'Final concluding sentence here.',
      },
    ],
  });
}

function bytesToBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}

describe('Base64 Utility (base64.ts)', () => {
  it('decodes standard and URL-safe base64 payloads cleanly', () => {
    const raw = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0xfb, 0xff]);
    const b64 = bytesToBase64(raw);
    assert.deepEqual(decodeBase64ToBytes(b64), raw);
    const urlSafe = b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    assert.deepEqual(decodeBase64ToBytes(urlSafe), raw);
    assert.deepEqual(decodeBase64ToBytes('   '), new Uint8Array(0));
  });
});

describe('Web Speech Driver (web-speech-driver.ts)', () => {
  it('waits up to 200ms for voiceschanged, sets utterance properties, and cancels cleanly without deadlock', async () => {
    const fakeVoices: SpeechSynthesisVoiceLike[] = [
      { voiceURI: 'Google US English', name: 'Google US English', lang: 'en_US' },
      { voiceURI: 'Google Deutsch', name: 'Google Deutsch', lang: 'de-DE' },
    ];
    let currentVoices: SpeechSynthesisVoiceLike[] = [];
    const listeners = new Set<() => void>();
    const spoken: SpeechSynthesisUtteranceLike[] = [];
    let cancelCalls = 0;

    const fakeSynth: SpeechSynthesisLike = {
      getVoices: () => currentVoices,
      speak(utt) {
        spoken.push(utt);
      },
      cancel() {
        cancelCalls += 1;
      },
      addEventListener(type, listener) {
        if (type === 'voiceschanged') listeners.add(listener);
      },
      removeEventListener(type, listener) {
        if (type === 'voiceschanged') listeners.delete(listener);
      },
    };

    const driver = new WebSpeechDriver({
      speechSynthesis: fakeSynth,
      createUtterance: (text) => ({
        text,
        lang: '',
        voice: null,
        rate: 1,
        pitch: 1,
        onend: null,
        onerror: null,
      }),
      voicesWaitTimeoutMs: 200,
      watchdogMs: 40,
    });

    setTimeout(() => {
      currentVoices = fakeVoices;
      for (const fn of listeners) fn();
    }, 15);

    const listed = await driver.listVoices();
    assert.equal(listed.length, 2);
    assert.equal(listed[0].lang, 'en-US');

    const doc = makeSampleDoc();
    const h1Chunk = doc.chunks[0]; // pitchSemitones: +1.0, rateMultiplier: 0.92
    const speakPromise = driver.speak(h1Chunk, listed[0], 'en-US', 1.25);

    assert.equal(spoken.length, 1);
    assert.equal(spoken[0].lang, 'en-US');
    assert.equal(spoken[0].voice?.voiceURI, 'Google US English');
    assert.equal(spoken[0].rate, 1.15);
    assert.equal(spoken[0].pitch, 1.05);

    spoken[0].onend?.();
    const res1 = await speakPromise;
    assert.equal(res1.completed, true);

    // Abort / pause triggers cancel()
    const abortCtrl = new AbortController();
    const abortedPromise = driver.speak(doc.chunks[1], null, 'en-US', 1.0, abortCtrl.signal);
    abortCtrl.abort();
    const res2 = await abortedPromise;
    assert.equal(res2.aborted, true);
    assert.ok(cancelCalls >= 1);

    // Watchdog prevents Chrome speechSynthesis stall deadlock
    const prevCancels = cancelCalls;
    const stalledPromise = driver.speak(doc.chunks[1], null, 'en-US', 1.0);
    const res3 = await stalledPromise;
    assert.equal(res3.completed, true);
    assert.equal(cancelCalls, prevCancels + 1);
  });

  it('restores prior onvoiceschanged handler when addEventListener is unavailable', async () => {
    let prevHandlerCalls = 0;
    const prevHandler = () => {
      prevHandlerCalls += 1;
    };
    let currentVoices: SpeechSynthesisVoiceLike[] = [];

    const fallbackSynth: SpeechSynthesisLike = {
      getVoices: () => currentVoices,
      speak() {},
      cancel() {},
      onvoiceschanged: prevHandler,
    };

    const driver = new WebSpeechDriver({
      speechSynthesis: fallbackSynth,
      voicesWaitTimeoutMs: 200,
    });

    setTimeout(() => {
      currentVoices = [
        { voiceURI: 'Fallback Voice', name: 'Fallback Voice', lang: 'en-US' },
      ];
      fallbackSynth.onvoiceschanged?.();
    }, 10);

    const listed = await driver.listVoices();
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, 'Fallback Voice');
    assert.equal(prevHandlerCalls, 1);
    assert.equal(fallbackSynth.onvoiceschanged, prevHandler);
  });

  it('appends terminal period only to dotless h1-h6 heading utterances without mutating chunk.text', async () => {
    assert.equal(
      formatUtteranceTextForSpeech({ blockKind: 'h1', text: 'Overview' }),
      'Overview.',
    );
    assert.equal(
      formatUtteranceTextForSpeech({ blockKind: 'h2', text: 'Key takeaway  ' }),
      'Key takeaway.',
    );
    assert.equal(
      formatUtteranceTextForSpeech({ blockKind: 'h6', text: 'Appendix A' }),
      'Appendix A.',
    );
    assert.equal(
      formatUtteranceTextForSpeech({ blockKind: 'h2', text: 'Why now?' }),
      'Why now?',
    );
    assert.equal(
      formatUtteranceTextForSpeech({ blockKind: 'h2', text: 'Watch out!' }),
      'Watch out!',
    );
    assert.equal(
      formatUtteranceTextForSpeech({ blockKind: 'h2', text: 'Version 2.0.' }),
      'Version 2.0.',
    );
    assert.equal(
      formatUtteranceTextForSpeech({ blockKind: 'h2', text: 'Prerequisites:' }),
      'Prerequisites:',
    );
    assert.equal(
      formatUtteranceTextForSpeech({ blockKind: 'p', text: 'Body sentence without period' }),
      'Body sentence without period',
    );

    const spokenUtterances: SpeechSynthesisUtteranceLike[] = [];
    const driver = new WebSpeechDriver({
      speechSynthesis: {
        getVoices: () => [],
        speak(utt) {
          spokenUtterances.push(utt);
          queueMicrotask(() => utt.onend?.());
        },
        cancel() {},
      },
      createUtterance: (text) => ({
        text,
        lang: '',
        voice: null,
        rate: 1,
        pitch: 1,
        onend: null,
        onerror: null,
      }),
    });

    const doc = buildDocumentModel({
      docId: 'doc_heading_tts',
      title: 'Heading Punctuation Test',
      url: 'https://example.com/headings',
      sourceType: 'article',
      primaryLanguage: {
        language: 'en-US',
        baseLanguage: 'en',
        source: 'chrome-i18n',
        confidence: 99,
        isReliable: true,
      },
      blocks: [
        { kind: 'h1', headingLevel: 1, text: 'Key takeaway' },
        { kind: 'h2', headingLevel: 2, text: 'Why use agents?' },
        { kind: 'h3', headingLevel: 3, text: 'Prerequisites:' },
        { kind: 'p', text: 'Body paragraph line' },
      ],
    });

    const originalTexts = doc.chunks.map((c) => c.text);
    for (const chunk of doc.chunks) {
      await driver.speak(chunk, null, 'en-US', 1.0);
    }

    assert.deepEqual(
      spokenUtterances.map((u) => u.text),
      ['Key takeaway.', 'Why use agents?', 'Prerequisites:', 'Body paragraph line'],
    );
    assert.deepEqual(
      doc.chunks.map((c) => c.text),
      originalTexts,
    );
  });
});

describe('Speech Engine (speech-engine.ts)', () => {
  it('speaks chunks with structure-aware prosody pauses and resolves per-chunk languages/voices', async () => {
    const doc = makeSampleDoc({
      lang: 'en-US',
      blockLanguages: { blk_2: 'es-ES' },
    });
    const sleepCalls: number[] = [];
    const spokenCalls: Array<{
      index: number;
      lang: string;
      voiceId: string | null;
      speed: number;
    }> = [];
    const voices: VoiceInfo[] = [
      {
        id: 'ws-en-US',
        name: 'English US',
        lang: 'en-US',
        engine: 'web-speech',
        qualityScore: 60,
        supportsSsmlProsody: false,
        supportsSsmlEmphasis: false,
      },
      {
        id: 'ws-es-ES',
        name: 'Spanish ES',
        lang: 'es-ES',
        engine: 'web-speech',
        qualityScore: 60,
        supportsSsmlProsody: false,
        supportsSsmlEmphasis: false,
      },
    ];

    const webSpeechDriver: WebSpeechDriverLike = {
      async listVoices() {
        return voices;
      },
      async speak(chunk, voice, lang, speed) {
        spokenCalls.push({
          index: chunk.index,
          lang,
          voiceId: voice?.id ?? null,
          speed,
        });
        return { completed: true, aborted: false, paused: false };
      },
      pause() {},
      stop() {},
    };

    const states: PlaybackState[] = [];
    const engine = new SpeechEngine({
      webSpeechDriver,
      sleep: async (ms, signal) => {
        sleepCalls.push(ms);
        return !signal?.aborted;
      },
      onStateChange: (s) => states.push(s),
    });

    engine.loadDocument(doc, { ...DEFAULT_SETTINGS, playbackSpeed: 1.1 }, { autoPlay: true });
    await engine.waitForIdle();

    assert.equal(engine.getState().status, 'completed');
    assert.equal(engine.getState().speed, 1.1);
    assert.equal(engine.getState().progressPercent, 100);
    assert.equal(spokenCalls.length, doc.chunks.length);
    assert.equal(spokenCalls[0].voiceId, 'ws-en-US');
    assert.equal(spokenCalls[3].lang, 'es-ES');
    assert.equal(spokenCalls[3].voiceId, 'ws-es-ES');
    assert.ok(sleepCalls.length > 0);
    assert.ok(states.some((s) => s.status === 'playing'));
  });

  it('supports transport navigation, speed scaling, pause/resume (including post-gap), and voice preference reload', async () => {
    const doc = makeSampleDoc();
    let resolveSpeak: ((r: PlaybackResult) => void) | null = null;
    const spokenChunks: Array<{ index: number; voiceId: string | null }> = [];
    let stopCount = 0;

    const webSpeechDriver: WebSpeechDriverLike = {
      async listVoices() {
        return [
          {
            id: 'ws-en-1',
            name: 'English One',
            lang: 'en-US',
            engine: 'web-speech',
            qualityScore: 60,
            supportsSsmlProsody: false,
            supportsSsmlEmphasis: false,
          },
          {
            id: 'ws-en-2',
            name: 'English Two',
            lang: 'en-US',
            engine: 'web-speech',
            qualityScore: 55,
            supportsSsmlProsody: false,
            supportsSsmlEmphasis: false,
          },
        ];
      },
      speak(chunk: SpeechChunk, voice, _lang, _speed, signal) {
        spokenChunks.push({ index: chunk.index, voiceId: voice?.id ?? null });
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
    };

    const engine = new SpeechEngine({
      webSpeechDriver,
      sleep: async (_ms, signal) => !signal?.aborted,
    });

    engine.loadDocument(doc, DEFAULT_SETTINGS);
    await engine.play(0);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(engine.getState().currentChunkIndex, 0);
    assert.equal(spokenChunks.at(-1)?.voiceId, 'ws-en-1');

    // Speed change updates remainingMs dynamically
    const rem1 = engine.getState().remainingMs;
    const speed2 = engine.setSpeed(2.0);
    assert.equal(speed2.speed, 2.0);
    assert.ok(speed2.remainingMs < rem1);

    // Pause -> change voice override -> Resume uses new voice
    engine.pause();
    assert.equal(engine.getState().status, 'paused');
    const stopsBeforePref = stopCount;
    engine.updateSettings({
      ...DEFAULT_SETTINGS,
      voicePreferences: { 'en-US': 'ws-en-2' },
    });
    assert.ok(stopCount > stopsBeforePref);
    assert.equal(engine.getState().currentVoiceId, null);

    await engine.resume();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(spokenChunks.at(-1)?.voiceId, 'ws-en-2');

    // Next/prev sentence & paragraph navigation
    await engine.nextSentence();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(engine.getState().currentChunkIndex, 1);

    await engine.nextParagraph();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(engine.getState().currentChunkIndex, 3);

    await engine.prevParagraph();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(engine.getState().currentChunkIndex, 1);

    await engine.prevSentence();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(engine.getState().currentChunkIndex, 0);

    engine.stop();
    assert.equal(engine.getState().status, 'stopped');
    assert.equal(engine.getState().currentChunkIndex, 0);
  });

  it('pauses during post-chunk gap and resumes on the next chunk, and surfaces Web Speech errors cleanly', async () => {
    const doc = makeSampleDoc();
    let resolveGap: ((ok: boolean) => void) | null = null;
    const triggerGap = (ok: boolean): void => {
      resolveGap?.(ok);
    };
    const spokenIndices: number[] = [];

    const engine = new SpeechEngine({
      webSpeechDriver: {
        async listVoices() {
          return [];
        },
        async speak(chunk) {
          spokenIndices.push(chunk.index);
          return { completed: true, aborted: false, paused: false };
        },
        pause() {},
        stop() {},
      },
      sleep: (ms, signal) => {
        if (ms <= 0 || signal?.aborted) {
          return Promise.resolve(!signal?.aborted);
        }
        return new Promise<boolean>((resolve) => {
          resolveGap = resolve;
          signal?.addEventListener('abort', () => resolve(false), { once: true });
        });
      },
    });

    engine.loadDocument(doc, DEFAULT_SETTINGS);
    await engine.play(0);
    await new Promise((r) => setTimeout(r, 10));
    // Chunk 0 has prePause 120ms -> resolve pre-pause so it speaks chunk 0 and enters post-pause (250ms)
    triggerGap(true);
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(spokenIndices, [0]);

    // Pause while inside post-chunk gap -> resume advances directly to chunk 1
    engine.pause();
    assert.equal(engine.getState().status, 'paused');
    await engine.resume();
    await new Promise((r) => setTimeout(r, 10));
    triggerGap(true);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(spokenIndices.includes(1), true);
    engine.stop();

    // Error propagation
    const errEngine = new SpeechEngine({
      webSpeechDriver: {
        async listVoices() {
          return [];
        },
        async speak() {
          throw new Error('Speech synthesis unavailable');
        },
        pause() {},
        stop() {},
      },
      sleep: async () => true,
    });
    errEngine.loadDocument(doc, DEFAULT_SETTINGS, { autoPlay: true });
    await errEngine.waitForIdle();
    assert.equal(errEngine.getState().status, 'error');
    assert.match(errEngine.getState().errorMessage ?? '', /Speech synthesis unavailable/);
  });
});

describe('Offscreen HTML & Message Handler (offscreen.html / offscreen.ts)', () => {
  it('offscreen.html has zero inline scripts/handlers and bundles keeping pdf.min.mjs external', async () => {
    const html = fs.readFileSync(
      path.join(ROOT_DIR, 'src', 'offscreen', 'offscreen.html'),
      'utf8',
    );
    assert.match(html, /<script\s+type="module"\s+src="offscreen\.js"><\/script>/);
    assert.equal(/<script(?![^>]*\bsrc=)/i.test(html), false);
    assert.equal(/\bon[a-z]+\s*=/i.test(html), false);

    const distOffscreenPath = path.join(ROOT_DIR, 'dist', 'offscreen', 'offscreen.js');
    if (!fs.existsSync(distOffscreenPath)) {
      await buildExtension();
    }
    const bundledJs = fs.readFileSync(distOffscreenPath, 'utf8');
    assert.match(bundledJs, /from\s+["']\.\.\/vendor\/pdfjs\/pdf\.min\.mjs["']/);
  });

  it('handles offscreen PDF, playback, state broadcast, and FILE_ACCESS_REQUIRED mapping cleanly', async () => {
    const distOffscreenPath = path.join(ROOT_DIR, 'dist', 'offscreen', 'offscreen.js');
    if (!fs.existsSync(distOffscreenPath)) {
      await buildExtension();
    }

    const prevDomMatrix = (globalThis as Record<string, unknown>).DOMMatrix;
    const prevChrome = (globalThis as Record<string, unknown>).chrome;
    const registeredListeners: Array<
      (
        msg: unknown,
        sender: unknown,
        sendResponse: (res: unknown) => void,
      ) => boolean | void
    > = [];
    const broadcasted: unknown[] = [];

    try {
      (globalThis as Record<string, unknown>).DOMMatrix = class {};
      (globalThis as Record<string, unknown>).chrome = {
        runtime: {
          getURL: (rel: string) => `chrome-extension://test-ext/${rel}`,
          sendMessage: async (msg: unknown) => {
            broadcasted.push(msg);
            throw new Error('Receiving end does not exist');
          },
          onMessage: {
            addListener: (fn: (typeof registeredListeners)[number]) => {
              registeredListeners.push(fn);
            },
          },
        },
      };

      const mod = (await import(
        `${distOffscreenPath}?test=${Date.now()}`
      )) as {
        createOffscreenMessageHandler: (deps?: Record<string, unknown>) => {
          engine: SpeechEngine;
          handleMessage: (msg: unknown) => Promise<unknown>;
        };
      };

      assert.equal(registeredListeners.length, 1);
      const listener = registeredListeners[0];

      // Ignores non-offscreen target messages synchronously
      assert.equal(
        listener({ target: 'background', type: 'CMD_GET_SNAPSHOT' }, {}, () => {}),
        false,
      );

      // Handles offscreen message via chrome.runtime.onMessage and emits EVT_PLAYBACK_STATE
      const doc = makeSampleDoc();
      const responseFromListener = await new Promise<Record<string, unknown>>(
        (resolve) => {
          const handled = listener(
            {
              target: 'offscreen',
              type: 'OFFSCREEN_LOAD_DOC',
              document: doc,
              settings: DEFAULT_SETTINGS,
              autoPlay: false,
              initialChunkIndex: 2,
              initialSpeed: 1.75,
            },
            {},
            (res) => resolve(res as Record<string, unknown>),
          );
          assert.equal(handled, true);
        },
      );

      assert.equal(responseFromListener.ok, true);
      const loadedState = responseFromListener.state as PlaybackState;
      assert.equal(loadedState.currentChunkIndex, 2);
      assert.equal(loadedState.speed, 1.75);
      assert.ok(
        broadcasted.some(
          (m) =>
            (m as { type?: string; target?: string }).target === 'broadcast' &&
            (m as { type?: string }).type === 'EVT_PLAYBACK_STATE',
        ),
      );

      // Test createOffscreenMessageHandler directly for PDF & transport commands
      const emittedStates: PlaybackState[] = [];
      const mockEngine = new SpeechEngine({
        webSpeechDriver: {
          async listVoices() {
            return [
              {
                id: 'ws-en-US',
                name: 'Mock US English',
                lang: 'en-US',
                engine: 'web-speech',
                qualityScore: 60,
                supportsSsmlProsody: false,
                supportsSsmlEmphasis: false,
              },
            ];
          },
          async speak() {
            return { completed: true, aborted: false, paused: false };
          },
          pause() {},
          stop() {},
        },
        sleep: async () => true,
        onStateChange: (s) => emittedStates.push(s),
      });

      const { handleMessage } = mod.createOffscreenMessageHandler({
        engine: mockEngine,
        pdfDeps: {
          getDocument: () => ({
            promise: Promise.resolve({
              numPages: 1,
              getPage: async () => ({
                view: [0, 0, 612, 792],
                getTextContent: async () => ({
                  items: [
                    {
                      str: 'Extracted PDF paragraph text.',
                      transform: [12, 0, 0, 12, 72, 700],
                      width: 200,
                      height: 12,
                    },
                  ],
                }),
              }),
            }),
          }),
        },
        fetchImpl: async (url: string) => {
          if (url.startsWith('file:///blocked')) {
            throw new Error('Failed to fetch file');
          }
          if (url.startsWith('file:///bad-buffer')) {
            return {
              ok: true,
              status: 200,
              arrayBuffer: async () => {
                throw new Error('ArrayBuffer read failed');
              },
            } as unknown as Response;
          }
          return {
            ok: true,
            status: 200,
            arrayBuffer: async () => new Uint8Array([0x25, 0x50, 0x44, 0x46]).buffer,
          } as unknown as Response;
        },
      });

      const parsedPdf = (await handleMessage({
        target: 'offscreen',
        type: 'OFFSCREEN_PARSE_PDF',
        title: 'Sample PDF',
        url: 'https://example.com/a.pdf',
        base64: bytesToBase64(new Uint8Array([0x25, 0x50, 0x44, 0x46])),
      })) as { kind: string; blocks?: Array<{ text: string }> };
      assert.equal(parsedPdf.kind, 'blocks');
      assert.equal(parsedPdf.blocks?.[0].text, 'Extracted PDF paragraph text.');

      const fileErr1 = (await handleMessage({
        target: 'offscreen',
        type: 'OFFSCREEN_FETCH_PARSE_PDF',
        title: 'Local',
        url: 'file:///blocked.pdf',
      })) as { kind: string; errorCode?: string };
      assert.equal(fileErr1.kind, 'error');
      assert.equal(fileErr1.errorCode, 'FILE_ACCESS_REQUIRED');

      const fileErr2 = (await handleMessage({
        target: 'offscreen',
        type: 'OFFSCREEN_FETCH_PARSE_PDF',
        title: 'Local',
        url: 'file:///bad-buffer.pdf',
      })) as { kind: string; errorCode?: string };
      assert.equal(fileErr2.kind, 'error');
      assert.equal(fileErr2.errorCode, 'FILE_ACCESS_REQUIRED');

      const voicesRes = (await handleMessage({
        target: 'offscreen',
        type: 'OFFSCREEN_LIST_VOICES',
      })) as { ok: boolean; voices: VoiceInfo[] };
      assert.equal(voicesRes.ok, true);
      assert.equal(voicesRes.voices.length, 1);
      assert.equal(voicesRes.voices[0].id, 'ws-en-US');

      await handleMessage({
        target: 'offscreen',
        type: 'OFFSCREEN_LOAD_DOC',
        document: doc,
        settings: DEFAULT_SETTINGS,
        autoPlay: false,
      });
      await handleMessage({ target: 'offscreen', type: 'OFFSCREEN_SEEK_CHUNK', chunkIndex: 1, autoPlay: false });
      await handleMessage({ target: 'offscreen', type: 'OFFSCREEN_SET_SPEED', speed: 2.0 });
      const getStateRes = (await handleMessage({
        target: 'offscreen',
        type: 'OFFSCREEN_GET_STATE',
      })) as { ok: boolean; state: PlaybackState };
      assert.equal(getStateRes.state.currentChunkIndex, 1);
      assert.equal(getStateRes.state.speed, 2.0);
    } finally {
      if (prevDomMatrix === undefined) {
        delete (globalThis as Record<string, unknown>).DOMMatrix;
      } else {
        (globalThis as Record<string, unknown>).DOMMatrix = prevDomMatrix;
      }
      if (prevChrome === undefined) {
        delete (globalThis as Record<string, unknown>).chrome;
      } else {
        (globalThis as Record<string, unknown>).chrome = prevChrome;
      }
    }
  });
});
