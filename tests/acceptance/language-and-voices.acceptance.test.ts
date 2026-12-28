import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

import { extractWebArticle } from '../../src/extraction/web-extractor.js';
import {
  baseLanguage,
  detectDocumentAndBlockLanguages,
  normalizeBcp47,
} from '../../src/language/language-detector.js';
import { resolveVoiceForLanguage } from '../../src/language/voice-mapper.js';
import { buildDocumentModel } from '../../src/parsing/prosody-builder.js';
import type {
  RawBlock,
  VoiceInfo,
  VoicePreferenceMap,
} from '../../src/shared/types.js';

function makePrimaryCatalog(): VoiceInfo[] {
  return [
    {
      id: 'en-US-Standard-A',
      name: 'en-US-Standard-A',
      lang: 'en-US',
      engine: 'web-speech',
      qualityScore: 50,
      supportsSsmlProsody: false,
      supportsSsmlEmphasis: false,
    },
    {
      id: 'en-US-HQ-F',
      name: 'en-US-HQ-F',
      lang: 'en-US',
      engine: 'web-speech',
      qualityScore: 70,
      supportsSsmlProsody: false,
      supportsSsmlEmphasis: false,
    },
    {
      id: 'es-ES-Base-B',
      name: 'es-ES-Base-B',
      lang: 'es-ES',
      engine: 'web-speech',
      qualityScore: 60,
      supportsSsmlProsody: false,
      supportsSsmlEmphasis: false,
    },
    {
      id: 'es-ES-HQ-A',
      name: 'es-ES-HQ-A',
      lang: 'es-ES',
      engine: 'web-speech',
      qualityScore: 70,
      supportsSsmlProsody: false,
      supportsSsmlEmphasis: false,
    },
    {
      id: 'es-US-Standard-A',
      name: 'es-US-Standard-A',
      lang: 'es-US',
      engine: 'web-speech',
      qualityScore: 50,
      supportsSsmlProsody: false,
      supportsSsmlEmphasis: false,
    },
    {
      id: 'fr-FR-Base-A',
      name: 'fr-FR-Base-A',
      lang: 'fr-FR',
      engine: 'web-speech',
      qualityScore: 60,
      supportsSsmlProsody: false,
      supportsSsmlEmphasis: false,
    },
    {
      id: 'fr-FR-HQ-B',
      name: 'fr-FR-HQ-B',
      lang: 'fr-FR',
      engine: 'web-speech',
      qualityScore: 70,
      supportsSsmlProsody: false,
      supportsSsmlEmphasis: false,
    },
    {
      id: 'de-DE-Base-A',
      name: 'de-DE-Base-A',
      lang: 'de-DE',
      engine: 'web-speech',
      qualityScore: 60,
      supportsSsmlProsody: false,
      supportsSsmlEmphasis: false,
    },
    {
      id: 'de-DE-HQ-G',
      name: 'de-DE-HQ-G',
      lang: 'de-DE',
      engine: 'web-speech',
      qualityScore: 70,
      supportsSsmlProsody: false,
      supportsSsmlEmphasis: false,
    },
    {
      id: 'ja-JP-Base-D',
      name: 'ja-JP-Base-D',
      lang: 'ja-JP',
      engine: 'web-speech',
      qualityScore: 60,
      supportsSsmlProsody: false,
      supportsSsmlEmphasis: false,
    },
    {
      id: 'ja-JP-HQ-B',
      name: 'ja-JP-HQ-B',
      lang: 'ja-JP',
      engine: 'web-speech',
      qualityScore: 70,
      supportsSsmlProsody: false,
      supportsSsmlEmphasis: false,
    },
    {
      id: 'cmn-CN-Base-B',
      name: 'cmn-CN-Base-B',
      lang: 'cmn-CN',
      engine: 'web-speech',
      qualityScore: 60,
      supportsSsmlProsody: false,
      supportsSsmlEmphasis: false,
    },
    {
      id: 'cmn-CN-HQ-C',
      name: 'cmn-CN-HQ-C',
      lang: 'cmn-CN',
      engine: 'web-speech',
      qualityScore: 70,
      supportsSsmlProsody: false,
      supportsSsmlEmphasis: false,
    },
    {
      id: 'cmn-TW-Base-A',
      name: 'cmn-TW-Base-A',
      lang: 'cmn-TW',
      engine: 'web-speech',
      qualityScore: 60,
      supportsSsmlProsody: false,
      supportsSsmlEmphasis: false,
    },
    {
      id: 'hi-IN-HQ-A',
      name: 'hi-IN-HQ-A',
      lang: 'hi-IN',
      engine: 'web-speech',
      qualityScore: 70,
      supportsSsmlProsody: false,
      supportsSsmlEmphasis: false,
    },
    {
      id: 'bn-IN-Base-A',
      name: 'bn-IN-Base-A',
      lang: 'bn-IN',
      engine: 'web-speech',
      qualityScore: 60,
      supportsSsmlProsody: false,
      supportsSsmlEmphasis: false,
    },
  ];
}

function makeWebSpeechCatalog(): VoiceInfo[] {
  return [
    {
      id: 'ws-en-US',
      name: 'Google US English',
      lang: 'en-US',
      engine: 'web-speech',
      qualityScore: 60,
      supportsSsmlProsody: false,
      supportsSsmlEmphasis: false,
    },
    {
      id: 'ws-es-ES',
      name: 'Google español',
      lang: 'es-ES',
      engine: 'web-speech',
      qualityScore: 60,
      supportsSsmlProsody: false,
      supportsSsmlEmphasis: false,
    },
    {
      id: 'ws-fr-FR',
      name: 'Google français',
      lang: 'fr-FR',
      engine: 'web-speech',
      qualityScore: 60,
      supportsSsmlProsody: false,
      supportsSsmlEmphasis: false,
    },
    {
      id: 'ws-de-DE',
      name: 'Google Deutsch',
      lang: 'de-DE',
      engine: 'web-speech',
      qualityScore: 60,
      supportsSsmlProsody: false,
      supportsSsmlEmphasis: false,
    },
    {
      id: 'ws-ja-JP',
      name: 'Google 日本語',
      lang: 'ja-JP',
      engine: 'web-speech',
      qualityScore: 60,
      supportsSsmlProsody: false,
      supportsSsmlEmphasis: false,
    },
    {
      id: 'ws-zh-CN',
      name: 'Google 普通话（中国大陆）',
      lang: 'zh-CN',
      engine: 'web-speech',
      qualityScore: 60,
      supportsSsmlProsody: false,
      supportsSsmlEmphasis: false,
    },
    {
      id: 'ws-hi-IN',
      name: 'Google हिन्दी',
      lang: 'hi-IN',
      engine: 'web-speech',
      qualityScore: 60,
      supportsSsmlProsody: false,
      supportsSsmlEmphasis: false,
    },
    {
      id: 'ws-sw-KE',
      name: 'Swahili (Kenya)',
      lang: 'sw-KE',
      engine: 'web-speech',
      qualityScore: 55,
      supportsSsmlProsody: false,
      supportsSsmlEmphasis: false,
    },
    {
      id: 'ws-bn-IN',
      name: 'Bengali (India)',
      lang: 'bn-IN',
      engine: 'web-speech',
      qualityScore: 55,
      supportsSsmlProsody: false,
      supportsSsmlEmphasis: false,
    },
  ];
}

async function withMockChromeDetectLanguage<T>(
  impl: (
    text: string,
    cb?: (res: { isReliable: boolean; languages: Array<{ language: string; percentage: number }> }) => void,
  ) => unknown,
  fn: () => Promise<T>,
): Promise<T> {
  const g = globalThis as { chrome?: unknown };
  const hadChrome = Object.prototype.hasOwnProperty.call(g, 'chrome');
  const prevChrome = g.chrome;
  g.chrome = {
    ...(typeof prevChrome === 'object' && prevChrome !== null ? prevChrome : {}),
    i18n: {
      detectLanguage: impl,
    },
  };
  try {
    return await fn();
  } finally {
    if (hadChrome) {
      g.chrome = prevChrome;
    } else {
      delete g.chrome;
    }
  }
}

describe('Acceptance: Language Detection & General Voice Mapping', () => {
  it('detects languages via chrome.i18n.detectLanguage and resolves voices across 9 distinct languages', async () => {
    const primaryVoices = makePrimaryCatalog();
    const webVoices = makeWebSpeechCatalog();

    const languageFixtures = [
      {
        detectedCode: 'en',
        htmlLang: undefined,
        expectedCanonical: 'en',
        expectedPrimaryId: 'en-US-HQ-F',
        expectedWebId: 'ws-en-US',
        sampleText: 'Modern browsers provide robust speech synthesis capabilities across devices and platforms.',
      },
      {
        detectedCode: 'es',
        htmlLang: 'en-US', // Reliable chrome.i18n overrides stale <html lang>
        expectedCanonical: 'es',
        expectedPrimaryId: 'es-ES-HQ-A',
        expectedWebId: 'ws-es-ES',
        sampleText: 'Los navegadores modernos ofrecen síntesis de voz natural con pausas claras y buena entonación.',
      },
      {
        detectedCode: 'fr',
        htmlLang: undefined,
        expectedCanonical: 'fr',
        expectedPrimaryId: 'fr-FR-HQ-B',
        expectedWebId: 'ws-fr-FR',
        sampleText: 'La lecture automatique améliore considérablement le confort sur les longs articles techniques.',
      },
      {
        detectedCode: 'de',
        htmlLang: undefined,
        expectedCanonical: 'de',
        expectedPrimaryId: 'de-DE-HQ-G',
        expectedWebId: 'ws-de-DE',
        sampleText: 'Strukturierte Sprachausgabe erkennt Überschriften, Absätze und Abkürzungen sehr zuverlässig.',
      },
      {
        detectedCode: 'ja',
        htmlLang: undefined,
        expectedCanonical: 'ja',
        expectedPrimaryId: 'ja-JP-HQ-B',
        expectedWebId: 'ws-ja-JP',
        sampleText: '構造を認識する音声読み上げ拡張機能は、見出しや段落ごとに自然な間合いと抑揚をつけます。',
      },
      {
        detectedCode: 'zh',
        htmlLang: undefined,
        expectedCanonical: 'zh-CN',
        expectedPrimaryId: 'cmn-CN-HQ-C',
        expectedWebId: 'ws-zh-CN',
        sampleText: '结构化语音朗读扩展能够准确识别文章标题、段落停顿并自动切换对应语言的神经语音。',
      },
      {
        detectedCode: 'hi',
        htmlLang: undefined,
        expectedCanonical: 'hi',
        expectedPrimaryId: 'hi-IN-HQ-A',
        expectedWebId: 'ws-hi-IN',
        sampleText: 'आधुनिक ब्राउज़र एक्सटेंशन लेखों और दस्तावेज़ों को स्पष्ट उच्चारण के साथ पढ़कर सुना सकते हैं।',
      },
      {
        detectedCode: 'sw',
        htmlLang: undefined,
        expectedCanonical: 'sw',
        expectedPrimaryId: null,
        expectedWebId: 'ws-sw-KE',
        sampleText: 'Kisomaji cha kisasa kinatambua lugha mbalimbali na kusoma makala kwa sauti safi na ya asili.',
      },
      {
        detectedCode: 'bn',
        htmlLang: undefined,
        expectedCanonical: 'bn',
        expectedPrimaryId: 'bn-IN-Base-A',
        expectedWebId: 'ws-bn-IN',
        sampleText: 'আধুনিক রিড-অ্যালাউড এক্সটেনশন স্বয়ংক্রিয়ভাবে ভাষা শনাক্ত করে এবং পরিষ্কারভাবে পাঠ করে।',
      },
    ];

    for (const fixture of languageFixtures) {
      await withMockChromeDetectLanguage(
        (_text, cb) => {
          const result = {
            isReliable: true,
            languages: [{ language: fixture.detectedCode, percentage: 96 }],
          };
          if (cb) {
            cb(result);
            return undefined;
          }
          return Promise.resolve(result);
        },
        async () => {
          const blocks: RawBlock[] = [{ kind: 'p', text: fixture.sampleText }];
          const { primaryLanguage, blockLanguages } =
            await detectDocumentAndBlockLanguages(blocks, fixture.htmlLang, {
              perParagraph: false,
            });

          assert.equal(primaryLanguage.source, 'chrome-i18n');
          assert.equal(primaryLanguage.language, fixture.expectedCanonical);
          assert.equal(primaryLanguage.baseLanguage, baseLanguage(fixture.expectedCanonical));

          const model = buildDocumentModel({
            docId: `doc-${fixture.detectedCode}`,
            title: 'Multilingual Sample',
            url: 'https://example.org/multilingual',
            sourceType: 'article',
            blocks,
            primaryLanguage,
            blockLanguages,
          });

          const chunkLang = model.chunks[0].lang;

          const resolvedPrimary = resolveVoiceForLanguage(chunkLang, primaryVoices, {}, {
            activeEngine: 'web-speech',
          });
          if (fixture.expectedPrimaryId === null) {
            assert.equal(resolvedPrimary.voice, null);
            assert.equal(resolvedPrimary.voiceId, null);
          } else {
            assert.equal(resolvedPrimary.voiceId, fixture.expectedPrimaryId);
            assert.ok(resolvedPrimary.voice);
          }

          const resolvedWeb = resolveVoiceForLanguage(chunkLang, webVoices, {}, {
            activeEngine: 'web-speech',
          });
          assert.equal(resolvedWeb.voiceId, fixture.expectedWebId);
          assert.ok(resolvedWeb.voice);
        },
      );
    }
  });

  it('falls back cleanly from unreliable chrome.i18n.detectLanguage to <html lang> and then to en-US default', async () => {
    // Promise-based chrome.i18n returning unreliable/low confidence -> <html lang="de_DE"> wins
    await withMockChromeDetectLanguage(
      () =>
        Promise.resolve({
          isReliable: false,
          languages: [{ language: 'es', percentage: 35 }],
        }),
      async () => {
        const dom = new JSDOM(
          `<!doctype html><html lang="de_DE"><head><title>Kurz</title></head><body><article><h1>Hallo</h1><p>Kurzer deutscher Text über Audio.</p></article></body></html>`,
          { url: 'https://example.de/kurz' },
        );
        const extracted = extractWebArticle(dom.window.document, 'https://example.de/kurz');
        const { primaryLanguage } = await detectDocumentAndBlockLanguages(
          extracted.blocks,
          extracted.htmlLang,
          { perParagraph: false },
        );

        assert.equal(primaryLanguage.source, 'html-lang');
        assert.equal(primaryLanguage.language, 'de-DE');

        const primaryResolved = resolveVoiceForLanguage(
          primaryLanguage.language,
          makePrimaryCatalog(),
          {},
          { activeEngine: 'web-speech' },
        );
        assert.equal(primaryResolved.voiceId, 'de-DE-HQ-G');
      },
    );

    // Undetermined detection + missing/invalid <html lang> -> default 'en-US'
    await withMockChromeDetectLanguage(
      () =>
        Promise.resolve({
          isReliable: false,
          languages: [{ language: 'und', percentage: 100 }],
        }),
      async () => {
        const { primaryLanguage } = await detectDocumentAndBlockLanguages(
          [{ kind: 'p', text: '12345 ???' }],
          'und',
          { perParagraph: false },
        );
        assert.equal(primaryLanguage.source, 'default');
        assert.equal(primaryLanguage.language, 'en-US');
        assert.equal(primaryLanguage.baseLanguage, 'en');
      },
    );

    // Missing <html lang> + high confidence (>= 65%) even when isReliable=false uses detected language
    const noHtmlResult = await detectDocumentAndBlockLanguages(
      [{ kind: 'p', text: 'Texto largo sin atributo lang en el documento HTML.' }],
      undefined,
      {
        perParagraph: false,
        detectFn: async () => ({
          isReliable: false,
          languages: [{ language: 'es', percentage: 72 }],
        }),
      },
    );
    assert.equal(noHtmlResult.primaryLanguage.source, 'chrome-i18n');
    assert.equal(noHtmlResult.primaryLanguage.language, 'es');
  });

  it('switches per-paragraph languages only on substantial reliable blocks and respects perParagraph=false', async () => {
    const blocks: RawBlock[] = [
      {
        kind: 'h1',
        headingLevel: 1,
        text: 'International Language Switching Benchmark',
      },
      {
        kind: 'p',
        text: 'This primary English section evaluates automatic paragraph language routing across multiple scripts.',
      },
      {
        kind: 'p',
        text: "C'est la vie.", // Short (<40 alpha chars) -> must NOT trigger erratic voice switch
      },
      {
        kind: 'p',
        text: 'Este párrafo en español tiene suficiente longitud para activar el cambio automático de voz.',
      },
      {
        kind: 'p',
        text: 'この日本語の段落は十分な長さがあるため、自動的に日本語の音声モデルへ切り替わります。さらに詳細を続けます。',
      },
      {
        kind: 'p',
        text: 'Aya hii ya Kiswahili ina urefu wa kutosha kubadilisha sauti kiotomatiki wakati wa usomaji.',
      },
    ];

    const detectFn = async (text: string) => {
      // Combined document sample includes the full multi-block excerpt, predominantly English
      if (text.includes('International Language Switching Benchmark') && text.includes('\n')) {
        return {
          isReliable: true,
          languages: [
            { language: 'en', percentage: 68 },
            { language: 'es', percentage: 12 },
          ],
        };
      }
      if (text.includes('español')) {
        return { isReliable: true, languages: [{ language: 'es', percentage: 95 }] };
      }
      if (text.includes('日本語')) {
        return { isReliable: true, languages: [{ language: 'ja', percentage: 97 }] };
      }
      if (text.includes('Kiswahili')) {
        return { isReliable: true, languages: [{ language: 'sw', percentage: 92 }] };
      }
      if (text.includes("C'est la vie")) {
        return { isReliable: true, languages: [{ language: 'fr', percentage: 99 }] };
      }
      return { isReliable: true, languages: [{ language: 'en', percentage: 94 }] };
    };

    // 1. perParagraph: true
    const switched = await detectDocumentAndBlockLanguages(blocks, 'en-US', {
      perParagraph: true,
      detectFn,
    });

    assert.equal(switched.primaryLanguage.baseLanguage, 'en');
    assert.equal(switched.blockLanguages['blk_2'], undefined); // Short French phrase ignored
    assert.equal(switched.blockLanguages['blk_3'], 'es');
    assert.equal(switched.blockLanguages['blk_4'], 'ja');
    assert.equal(switched.blockLanguages['blk_5'], 'sw');

    const switchedModel = buildDocumentModel({
      docId: 'doc-per-paragraph-on',
      title: 'Multilingual',
      url: 'https://example.org/multi',
      sourceType: 'article',
      blocks,
      primaryLanguage: switched.primaryLanguage,
      blockLanguages: switched.blockLanguages,
    });

    assert.deepEqual(switchedModel.detectedLanguages, ['en', 'es', 'ja', 'sw']);
    const webCatalog = makeWebSpeechCatalog();
    const chunkFor = (blockId: string) => {
      const found = switchedModel.chunks.find((c) => c.blockId === blockId);
      assert.ok(found, `Expected chunk for ${blockId}`);
      return found;
    };
    assert.equal(
      resolveVoiceForLanguage(chunkFor('blk_2').lang, webCatalog, {}, { activeEngine: 'web-speech' }).voiceId,
      'ws-en-US',
    );
    assert.equal(
      resolveVoiceForLanguage(chunkFor('blk_3').lang, webCatalog, {}, { activeEngine: 'web-speech' }).voiceId,
      'ws-es-ES',
    );
    assert.equal(
      resolveVoiceForLanguage(chunkFor('blk_4').lang, webCatalog, {}, { activeEngine: 'web-speech' }).voiceId,
      'ws-ja-JP',
    );
    assert.equal(
      resolveVoiceForLanguage(chunkFor('blk_5').lang, webCatalog, {}, { activeEngine: 'web-speech' }).voiceId,
      'ws-sw-KE',
    );

    // 2. perParagraph: false keeps whole document in primary language
    const disabled = await detectDocumentAndBlockLanguages(blocks, 'en-US', {
      perParagraph: false,
      detectFn,
    });
    assert.deepEqual(disabled.blockLanguages, {});
    const disabledModel = buildDocumentModel({
      docId: 'doc-per-paragraph-off',
      title: 'Multilingual',
      url: 'https://example.org/multi',
      sourceType: 'article',
      blocks,
      primaryLanguage: disabled.primaryLanguage,
      blockLanguages: disabled.blockLanguages,
    });
    assert.deepEqual(disabledModel.detectedLanguages, ['en']);
  });

  it('honors user voice overrides, bidirectional BCP-47 aliases, and graceful empty-voice fallbacks', () => {
    const primaryCatalog = makePrimaryCatalog();

    // Alias canonicalization checks
    assert.equal(normalizeBcp47('iw_IL'), 'he-IL');
    assert.equal(normalizeBcp47('no_NO'), 'nb-NO');
    assert.equal(normalizeBcp47('zh_Hant'), 'zh-TW');
    assert.equal(normalizeBcp47('zh'), 'zh-CN');

    // User overrides: exact BCP-47, macrolanguage alias (zh-CN -> cmn-CN), and base-lang fallback
    const prefs: VoicePreferenceMap = {
      'fr-FR': 'fr-FR-Base-A',
      'zh-CN': 'cmn-CN-Base-B',
      es: 'es-US-Standard-A',
      'de-DE': 'non-existent-voice-id',
    };

    const frOverride = resolveVoiceForLanguage('fr-FR', primaryCatalog, prefs, {
      activeEngine: 'web-speech',
    });
    assert.equal(frOverride.voiceId, 'fr-FR-Base-A');

    // Requesting 'cmn-CN' picks up user's 'zh-CN' override
    const zhAliasOverride = resolveVoiceForLanguage('cmn-CN', primaryCatalog, prefs, {
      activeEngine: 'web-speech',
    });
    assert.equal(zhAliasOverride.voiceId, 'cmn-CN-Base-B');

    // Requesting 'es-ES' picks up base-lang 'es' override when no 'es-ES' key exists
    const esBaseOverride = resolveVoiceForLanguage('es-ES', primaryCatalog, prefs, {
      activeEngine: 'web-speech',
    });
    assert.equal(esBaseOverride.voiceId, 'es-US-Standard-A');

    // Stale/missing override falls back gracefully to best matching voice (de-DE-HQ-G)
    const deStaleFallback = resolveVoiceForLanguage('de-DE', primaryCatalog, prefs, {
      activeEngine: 'web-speech',
    });
    assert.equal(deStaleFallback.voiceId, 'de-DE-HQ-G');

    // Traditional Mandarin alias: zh-TW -> cmn-TW
    const twResolved = resolveVoiceForLanguage('zh-TW', primaryCatalog, {}, {
      activeEngine: 'web-speech',
    });
    assert.equal(twResolved.voiceId, 'cmn-TW-Base-A');

    // Legacy Chrome codes (iw -> he, no -> nb, tl -> fil) resolve seamlessly against Web Speech catalog
    const legacyWebCatalog: VoiceInfo[] = [
      {
        id: 'he-IL-voice',
        name: 'Hebrew Voice',
        lang: 'he-IL',
        engine: 'web-speech',
        qualityScore: 60,
        supportsSsmlProsody: false,
        supportsSsmlEmphasis: false,
      },
      {
        id: 'nb-NO-voice',
        name: 'Norwegian Voice',
        lang: 'nb-NO',
        engine: 'web-speech',
        qualityScore: 60,
        supportsSsmlProsody: false,
        supportsSsmlEmphasis: false,
      },
      {
        id: 'fil-PH-voice',
        name: 'Filipino Voice',
        lang: 'fil-PH',
        engine: 'web-speech',
        qualityScore: 60,
        supportsSsmlProsody: false,
        supportsSsmlEmphasis: false,
      },
    ];
    assert.equal(resolveVoiceForLanguage('iw', legacyWebCatalog, {}, { activeEngine: 'web-speech' }).voiceId, 'he-IL-voice');
    assert.equal(resolveVoiceForLanguage('no', legacyWebCatalog, {}, { activeEngine: 'web-speech' }).voiceId, 'nb-NO-voice');
    assert.equal(resolveVoiceForLanguage('tl', legacyWebCatalog, {}, { activeEngine: 'web-speech' }).voiceId, 'fil-PH-voice');

    // Empty voice catalog (e.g. headless Linux Web Speech) preserves canonical BCP-47 lang cleanly
    for (const tag of ['en-US', 'es-ES', 'fr-FR', 'de-DE', 'ja-JP', 'zh-CN', 'hi-IN', 'sw', 'bn']) {
      const emptyFallback = resolveVoiceForLanguage(tag, [], {}, { activeEngine: 'web-speech' });
      assert.equal(emptyFallback.voice, null);
      assert.equal(emptyFallback.voiceId, null);
      assert.equal(emptyFallback.lang, tag);
    }
  });
});
