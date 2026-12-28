import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import type { RawBlock, VoiceInfo } from '../../src/shared/types.js';
import {
  baseLanguage,
  detectDocumentAndBlockLanguages,
  normalizeBcp47,
} from '../../src/language/language-detector.js';
import { resolveVoiceForLanguage } from '../../src/language/voice-mapper.js';

function makeWebVoice(
  id: string,
  lang: string,
  qualityScore = 60,
): VoiceInfo {
  return {
    id,
    name: id,
    lang,
    engine: 'web-speech',
    qualityScore,
    supportsSsmlProsody: false,
    supportsSsmlEmphasis: false,
  };
}

describe('BCP-47 Normalization & Base Language Extraction', () => {
  it('normalizes casing, underscores, legacy ISO codes, and generic Chinese variants', () => {
    assert.equal(normalizeBcp47('en_us'), 'en-US');
    assert.equal(normalizeBcp47('FR-fr'), 'fr-FR');
    assert.equal(normalizeBcp47('sr_cyrl_rs'), 'sr-Cyrl-RS');
    assert.equal(normalizeBcp47('es_419'), 'es-419');

    // Legacy Chrome ISO code mappings
    assert.equal(normalizeBcp47('iw'), 'he');
    assert.equal(normalizeBcp47('iw-IL'), 'he-IL');
    assert.equal(normalizeBcp47('in'), 'id');
    assert.equal(normalizeBcp47('in_ID'), 'id-ID');
    assert.equal(normalizeBcp47('ji'), 'yi');
    assert.equal(normalizeBcp47('mo'), 'ro');
    assert.equal(normalizeBcp47('no'), 'nb');
    assert.equal(normalizeBcp47('no_NO'), 'nb-NO');

    // Generic Chinese defaults
    assert.equal(normalizeBcp47('zh'), 'zh-CN');
    assert.equal(normalizeBcp47('zh-Hant'), 'zh-TW');
    assert.equal(normalizeBcp47('zh_Hant'), 'zh-TW');
    assert.equal(normalizeBcp47('zh-Hant-HK'), 'zh-Hant-HK');
    assert.equal(normalizeBcp47('zh-CN'), 'zh-CN');

    // BCP-47 extensions & private-use singletons (-u-, -t-, -x-)
    assert.equal(normalizeBcp47('en-US-x-twain'), 'en-US-x-twain');
    assert.equal(normalizeBcp47('en_US-X-Twain'), 'en-US-x-twain');
    assert.equal(normalizeBcp47('en_US-u-ca-gregory'), 'en-US-u-ca-gregory');
    assert.equal(normalizeBcp47('de_DE-t-en-GB'), 'de-DE-t-en-gb');
    assert.equal(
      normalizeBcp47('en-US-u-ca-gregory-x-a-b'),
      'en-US-u-ca-gregory-x-a-b',
    );
    assert.equal(normalizeBcp47('en-US-x'), '');
    assert.equal(normalizeBcp47('en-US-u'), '');
    assert.equal(normalizeBcp47('en-US-u-x-foo'), '');

    // Undetermined / invalid tags
    assert.equal(normalizeBcp47('und'), '');
    assert.equal(normalizeBcp47('zz'), '');
    assert.equal(normalizeBcp47(''), '');
    assert.equal(normalizeBcp47('   '), '');
    assert.equal(normalizeBcp47('bad!tag'), '');

    assert.equal(baseLanguage('en-US'), 'en');
    assert.equal(baseLanguage('iw-IL'), 'he');
    assert.equal(baseLanguage('no-NO'), 'nb');
    assert.equal(baseLanguage('zh-Hant'), 'zh');
    assert.equal(baseLanguage('und'), '');
  });
});

describe('Automatic Language Detection (chrome.i18n + <html lang> fallback + per-paragraph)', () => {
  it('uses reliable chrome.i18n detection over mismatched <html lang> and caps sample <= 1500 chars', async () => {
    let capturedSample = '';
    const blocks: RawBlock[] = [
      { kind: 'h1', text: 'Un artículo interesante sobre tecnología moderna' },
      { kind: 'p', text: 'palabra '.repeat(350).trim() },
    ];

    const res = await detectDocumentAndBlockLanguages(blocks, 'en-US', {
      perParagraph: false,
      detectFn: async (text) => {
        capturedSample = text;
        return {
          isReliable: true,
          languages: [{ language: 'es', percentage: 92 }],
        };
      },
    });

    assert.ok(capturedSample.length <= 1500);
    assert.equal(res.primaryLanguage.language, 'es');
    assert.equal(res.primaryLanguage.baseLanguage, 'es');
    assert.equal(res.primaryLanguage.source, 'chrome-i18n');
    assert.equal(res.primaryLanguage.confidence, 92);
    assert.equal(res.primaryLanguage.isReliable, true);
    assert.deepEqual(res.blockLanguages, {});
  });

  it('uses global chrome.i18n.detectLanguage when detectFn is omitted', async () => {
    const prevChrome = (globalThis as Record<string, unknown>).chrome;
    try {
      (globalThis as Record<string, unknown>).chrome = {
        i18n: {
          detectLanguage: async () => ({
            isReliable: true,
            languages: [{ language: 'ja', percentage: 98 }],
          }),
        },
      };

      const res = await detectDocumentAndBlockLanguages(
        [{ kind: 'p', text: 'これは日本語のテスト文章です。' }],
        undefined,
        { perParagraph: false },
      );

      assert.equal(res.primaryLanguage.language, 'ja');
      assert.equal(res.primaryLanguage.source, 'chrome-i18n');
    } finally {
      if (prevChrome === undefined) {
        delete (globalThis as Record<string, unknown>).chrome;
      } else {
        (globalThis as Record<string, unknown>).chrome = prevChrome;
      }
    }
  });

  it('falls back to normalized <html lang> when unreliable, and en-US when <html lang> is absent/invalid', async () => {
    const blocks: RawBlock[] = [{ kind: 'p', text: 'Short ambiguous phrase.' }];

    const htmlFallback = await detectDocumentAndBlockLanguages(blocks, 'fr_FR', {
      perParagraph: false,
      detectFn: async () => ({
        isReliable: false,
        languages: [{ language: 'de', percentage: 75 }],
      }),
    });
    assert.equal(htmlFallback.primaryLanguage.language, 'fr-FR');
    assert.equal(htmlFallback.primaryLanguage.baseLanguage, 'fr');
    assert.equal(htmlFallback.primaryLanguage.source, 'html-lang');

    // Absent htmlLang + high confidence (>= 65%) still accepts detected language
    const noHtmlHighConf = await detectDocumentAndBlockLanguages(blocks, undefined, {
      perParagraph: false,
      detectFn: async () => ({
        isReliable: false,
        languages: [{ language: 'pt', percentage: 72 }],
      }),
    });
    assert.equal(noHtmlHighConf.primaryLanguage.language, 'pt');
    assert.equal(noHtmlHighConf.primaryLanguage.source, 'chrome-i18n');

    // Absent/invalid htmlLang + low confidence falls back to en-US
    const defaultFallback = await detectDocumentAndBlockLanguages(blocks, 'und', {
      perParagraph: false,
      detectFn: async () => ({
        isReliable: false,
        languages: [{ language: 'und', percentage: 40 }],
      }),
    });
    assert.equal(defaultFallback.primaryLanguage.language, 'en-US');
    assert.equal(defaultFallback.primaryLanguage.baseLanguage, 'en');
    assert.equal(defaultFallback.primaryLanguage.source, 'default');
    assert.equal(defaultFallback.primaryLanguage.isReliable, false);
  });

  it('performs conservative per-paragraph language switching only on >=40 alpha chars, reliable >=70%, and distinct baseLanguage', async () => {
    const blocks: RawBlock[] = [
      {
        kind: 'p',
        text: 'This is a long primary English paragraph discussing international collaboration across teams.',
      },
      {
        kind: 'p',
        // Short foreign quote (< 40 alpha chars even with numbers/punctuation) must NOT trigger switch
        text: 'C’est la vie! 1234567890 (2025).',
      },
      {
        kind: 'p',
        // Spaced single letters (21 alpha + 20 spaces = 41 raw chars, < 40 alpha chars) must NOT trigger switch
        text: 'a b c d e f g h i j k l m n o p q r s t u',
      },
      {
        kind: 'p',
        // Long French paragraph (>= 40 chars, reliable >= 70%, different base) MUST switch
        text: 'Ceci est un paragraphe complet rédigé en français pour tester la détection automatique.',
      },
      {
        kind: 'p',
        // Long British English paragraph shares baseLanguage 'en' -> must NOT override
        text: 'This British English paragraph mentions colour and flavour throughout the entire section.',
      },
      {
        kind: 'p',
        // Long German paragraph with unreliable or <70% detection must NOT override
        text: 'Dies ist ein längerer deutscher Absatz über Architektur und Softwareentwicklung.',
      },
    ];

    const calls: string[] = [];
    const mockDetect = async (text: string) => {
      calls.push(text);
      if (text.startsWith('a b c')) {
        return { isReliable: true, languages: [{ language: 'fr', percentage: 99 }] };
      }
      if (text.startsWith('Ceci est un paragraphe')) {
        return { isReliable: true, languages: [{ language: 'fr', percentage: 94 }] };
      }
      if (text.startsWith('This British English')) {
        return { isReliable: true, languages: [{ language: 'en-GB', percentage: 95 }] };
      }
      if (text.startsWith('Dies ist ein längerer')) {
        return { isReliable: true, languages: [{ language: 'de', percentage: 64 }] };
      }
      return { isReliable: true, languages: [{ language: 'en', percentage: 96 }] };
    };

    const res = await detectDocumentAndBlockLanguages(blocks, 'en-US', {
      perParagraph: true,
      detectFn: mockDetect,
    });

    assert.equal(res.primaryLanguage.language, 'en');
    assert.deepEqual(res.blockLanguages, {
      blk_3: 'fr',
    });
    // Ensure short blocks (blk_1 and spaced-letter blk_2) were skipped before detectFn
    assert.equal(
      calls.some((c) => c.startsWith('C’est la vie') || c.startsWith('a b c')),
      false,
    );

    const noPerParagraph = await detectDocumentAndBlockLanguages(blocks, 'en-US', {
      perParagraph: false,
      detectFn: mockDetect,
    });
    assert.deepEqual(noPerParagraph.blockLanguages, {});
  });
});

describe('General Language Voice Mapping (Web Speech)', () => {
  const voiceCatalog: VoiceInfo[] = [
    makeWebVoice('en-US-Local-Standard', 'en-US', 50),
    makeWebVoice('en-US-Local-Wavenet', 'en-US', 60),
    makeWebVoice('en-US-Network-HQ', 'en-US', 70),
    makeWebVoice('en-GB-Local-A', 'en-GB', 60),
    makeWebVoice('es-ES-HQ', 'es-ES', 70),
    makeWebVoice('fr-FR-HQ', 'fr-FR', 70),
    makeWebVoice('de-DE-HQ', 'de-DE', 70),
    makeWebVoice('ja-JP-HQ', 'ja-JP', 70),
    makeWebVoice('cmn-CN-Local', 'cmn-CN', 60),
    makeWebVoice('cmn-TW-Local', 'cmn-TW', 60),
    makeWebVoice('yue-HK-Local', 'yue-HK', 60),
    makeWebVoice('fil-PH-Local', 'fil-PH', 60),
    makeWebVoice('nb-NO-Local', 'nb-NO', 60),
    makeWebVoice('he-IL-Local', 'he-IL', 60),
    makeWebVoice('hi-IN-HQ', 'hi-IN', 70),
    makeWebVoice('ar-XA-Local', 'ar-XA', 60),
    makeWebVoice('sw-KE-Local', 'sw-KE', 55),
    makeWebVoice('bn-IN-Local', 'bn-IN', 60),
    makeWebVoice('uk-UA-Local', 'uk-UA', 60),
    makeWebVoice('pt-BR-HQ', 'pt-BR', 70),
    makeWebVoice('pt-PT-Local', 'pt-PT', 60),
    // Dynamic unlisted language test (Zulu)
    makeWebVoice('zu-ZA-Local', 'zu-ZA', 55),
  ];

  it('resolves all representative & diverse Chrome-detected languages with bidirectional aliases', () => {
    const expectedCases: Array<[string, string, string]> = [
      ['en-US', 'en-US-Network-HQ', 'en-US'],
      ['es-ES', 'es-ES-HQ', 'es-ES'],
      ['fr-FR', 'fr-FR-HQ', 'fr-FR'],
      ['de-DE', 'de-DE-HQ', 'de-DE'],
      ['ja-JP', 'ja-JP-HQ', 'ja-JP'],
      ['zh-CN', 'cmn-CN-Local', 'cmn-CN'],
      ['zh-Hans', 'cmn-CN-Local', 'cmn-CN'],
      ['zh-TW', 'cmn-TW-Local', 'cmn-TW'],
      ['zh-Hant', 'cmn-TW-Local', 'cmn-TW'],
      ['zh-HK', 'yue-HK-Local', 'yue-HK'],
      ['tl', 'fil-PH-Local', 'fil-PH'],
      ['no', 'nb-NO-Local', 'nb-NO'],
      ['iw', 'he-IL-Local', 'he-IL'],
      ['hi-IN', 'hi-IN-HQ', 'hi-IN'],
      ['ar', 'ar-XA-Local', 'ar-XA'],
      ['sw', 'sw-KE-Local', 'sw-KE'],
      ['bn', 'bn-IN-Local', 'bn-IN'],
      ['uk', 'uk-UA-Local', 'uk-UA'],
      ['pt-BR', 'pt-BR-HQ', 'pt-BR'],
      ['pt', 'pt-BR-HQ', 'pt-BR'],
      ['zu', 'zu-ZA-Local', 'zu-ZA'],
      ['en-HK', 'en-US-Network-HQ', 'en-US'],
    ];

    for (const [targetLang, expectedVoiceId, expectedResolvedLang] of expectedCases) {
      const resolved = resolveVoiceForLanguage(targetLang, voiceCatalog, {}, {
        activeEngine: 'web-speech',
      });
      assert.equal(
        resolved.voiceId,
        expectedVoiceId,
        `Expected ${targetLang} -> ${expectedVoiceId}, got ${resolved.voiceId}`,
      );
      assert.equal(resolved.lang, expectedResolvedLang);
      assert.ok(resolved.voice);
    }

    // Also verify reverse alias: fil-PH -> tl-PH when only tl-PH exists (Web Speech)
    const webTlOnly = [makeWebVoice('Tagalog PH', 'tl-PH')];
    const filResolved = resolveVoiceForLanguage('fil-PH', webTlOnly, {}, {
      activeEngine: 'web-speech',
    });
    assert.equal(filResolved.voiceId, 'Tagalog PH');
    assert.equal(filResolved.lang, 'tl-PH');

    // Cantonese zh-HK must not fall back to Mandarin cmn-CN
    const mandarinOnly = [makeWebVoice('cmn-CN-Local', 'cmn-CN')];
    const hkMissing = resolveVoiceForLanguage('zh-HK', mandarinOnly, {}, {
      activeEngine: 'web-speech',
    });
    assert.equal(hkMissing.voice, null);
    assert.equal(hkMissing.voiceId, null);
    assert.equal(hkMissing.lang, 'zh-HK');
  });

  it('honors user explicit voice overrides in priority order and prefers exact region over higher-score base region', () => {
    const prefs = {
      'en-US': 'en-US-Local-Standard',
      en: 'en-GB-Local-A',
      'zh-CN': 'cmn-CN-Local',
    };

    const usOverride = resolveVoiceForLanguage('en-US', voiceCatalog, prefs);
    assert.equal(usOverride.voiceId, 'en-US-Local-Standard');

    const auBaseOverride = resolveVoiceForLanguage('en-AU', voiceCatalog, prefs);
    assert.equal(auBaseOverride.voiceId, 'en-GB-Local-A');

    // Without overrides, exact regional match en-GB beats higher-quality en-US-Network-HQ
    const gbExact = resolveVoiceForLanguage('en-GB', voiceCatalog, {});
    assert.equal(gbExact.voiceId, 'en-GB-Local-A');
    assert.equal(gbExact.lang, 'en-GB');
  });

  it('handles missing-voice fallback cleanly for Web Speech', () => {
    const missingLang = resolveVoiceForLanguage('xh', voiceCatalog, {}, {
      activeEngine: 'web-speech',
    });
    assert.deepEqual(missingLang, {
      voice: null,
      lang: 'xh',
      voiceId: null,
    });

    const emptyWebSpeech = resolveVoiceForLanguage('fr_fr', [], {}, {
      activeEngine: 'web-speech',
    });
    assert.deepEqual(emptyWebSpeech, {
      voice: null,
      lang: 'fr-FR',
      voiceId: null,
    });
  });
});
