import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { MAX_CHUNK_CHARS } from '../../src/shared/constants.js';
import type { LanguageDetectionResult, RawBlock } from '../../src/shared/types.js';
import { splitSentences } from '../../src/parsing/sentence-splitter.js';
import {
  buildChunkSsml,
  buildDocumentModel,
  getProsodyForChunk,
} from '../../src/parsing/prosody-builder.js';

describe('splitSentences (Abbreviation & Clause Protection)', () => {
  it('returns empty array for empty or whitespace-only input', () => {
    assert.deepEqual(splitSentences(''), []);
    assert.deepEqual(splitSentences('   \n\t  '), []);
  });

  it('protects complex multilingual abbreviations, initials, decimals, and versions', () => {
    const complex =
      'Dr. Smith met Prof. J. R. R. Tolkien at 3.14 p.m. in the U.S. vs. U.K., e.g. St. Louis, Fig. 2, etc.';
    assert.deepEqual(splitSentences(complex, 'en'), [complex]);

    const withNext = `${complex} They discussed v2.4.1 today.`;
    assert.deepEqual(splitSentences(withNext, 'en'), [
      complex,
      'They discussed v2.4.1 today.',
    ]);
  });

  it('protects titles, initials, editorial refs, months, and org abbreviations across languages', () => {
    assert.deepEqual(
      splitSentences(
        'Mr. Jones, Mrs. Brown, Ms. Lee, Mx. Taylor, Rev. King, Gen. Grant, Col. Sanders, Lt. Dan, Sgt. Pepper, Capt. Kirk, and A. Smith met John F. Kennedy.',
        'en',
      ),
      [
        'Mr. Jones, Mrs. Brown, Ms. Lee, Mx. Taylor, Rev. King, Gen. Grant, Col. Sanders, Lt. Dan, Sgt. Pepper, Capt. Kirk, and A. Smith met John F. Kennedy.',
      ],
    );

    assert.deepEqual(
      splitSentences('M. Dupont et Mme. Curie ont parlé à Mlle. Martin. Au revoir!', 'fr'),
      ['M. Dupont et Mme. Curie ont parlé à Mlle. Martin.', 'Au revoir!'],
    );

    assert.deepEqual(
      splitSentences(
        'Sr. García, Sra. López y Srta. Ruiz leyeron p.ej. el texto. ¡Gracias!',
        'es',
      ),
      ['Sr. García, Sra. López y Srta. Ruiz leyeron p.ej. el texto.', '¡Gracias!'],
    );

    assert.deepEqual(
      splitSentences(
        'Hr. Müller und Fr. Weber lasen z.B. Nr. 4 bzw. Abb. 2, Gl. 3 auf S. 10, d.h. u.a. Kapitel 1. Ende!',
        'de',
      ),
      [
        'Hr. Müller und Fr. Weber lasen z.B. Nr. 4 bzw. Abb. 2, Gl. 3 auf S. 10, d.h. u.a. Kapitel 1.',
        'Ende!',
      ],
    );

    assert.deepEqual(
      splitSentences(
        'Compare Brown v. Board, Figs. 1-2, Eq. 3, Eqs. 4-5, Vol. 2, No. 1, Nos. 2-3, Ch. 4, Sec. 5, Art. 6, p. 7, pp. 8-9, ed. Smith, eds. Jones, trans. Doe, viz. details, cf. Appendix, ca. 1990, approx. 5 km, Smith et al. (2020), i.e. facts, etc. and more.',
        'en',
      ),
      [
        'Compare Brown v. Board, Figs. 1-2, Eq. 3, Eqs. 4-5, Vol. 2, No. 1, Nos. 2-3, Ch. 4, Sec. 5, Art. 6, p. 7, pp. 8-9, ed. Smith, eds. Jones, trans. Doe, viz. details, cf. Appendix, ca. 1990, approx. 5 km, Smith et al. (2020), i.e. facts, etc. and more.',
      ],
    );

    assert.deepEqual(
      splitSentences(
        'Born on Jan. 5, Feb. 6, Mar. 7, Apr. 8, Aug. 9, Sept. 10, Sep. 11, Oct. 12, Nov. 13, or Dec. 14 at Acme Inc. Board, Beta Ltd. Group, Gamma Corp. HQ, Delta Co. Partners in the E.U. Council.',
        'en',
      ),
      [
        'Born on Jan. 5, Feb. 6, Mar. 7, Apr. 8, Aug. 9, Sept. 10, Sep. 11, Oct. 12, Nov. 13, or Dec. 14 at Acme Inc. Board, Beta Ltd. Group, Gamma Corp. HQ, Delta Co. Partners in the E.U. Council.',
      ],
    );

    assert.deepEqual(
      splitSentences('Martin Luther King Jr. Day and Sr. Citizen Day.', 'en'),
      ['Martin Luther King Jr. Day and Sr. Citizen Day.'],
    );
  });

  it('splits lowercase sentence-final no. and art. while protecting capitalized or reference No. / Art.', () => {
    assert.deepEqual(
      splitSentences('I told him no. Then I studied art. Later we left.', 'en'),
      ['I told him no.', 'Then I studied art.', 'Later we left.'],
    );
    assert.deepEqual(
      splitSentences(
        'See No. 5 and Art. 3 for details. Also check section no. 4 and art. 2 today.',
        'en',
      ),
      [
        'See No. 5 and Art. 3 for details.',
        'Also check section no. 4 and art. 2 today.',
      ],
    );
  });

  it('handles ellipses followed by lowercase continuation vs new capitalized sentence', () => {
    assert.deepEqual(
      splitSentences('Wait... what happened next? Nothing... really.', 'en'),
      ['Wait... what happened next?', 'Nothing... really.'],
    );
    assert.deepEqual(
      splitSentences('Wait… why did that stop? Pause... Next sentence!', 'en'),
      ['Wait… why did that stop?', 'Pause...', 'Next sentence!'],
    );
  });

  it('falls back gracefully when given an invalid or exotic language tag', () => {
    assert.deepEqual(
      splitSentences('Dr. Smith arrived. She spoke clearly.', 'not-a-valid-tag-$$$'),
      ['Dr. Smith arrived.', 'She spoke clearly.'],
    );
  });

  it('splits sentences > 260 chars cleanly at clause punctuation nearest midpoint without breaking numbers', () => {
    const firstClause =
      'When analyzing 1,000,000 telemetry records collected at 12:30 across distributed regional clusters over several months of intensive validation testing';
    const secondClause =
      'engineers observed consistent throughput gains across every single benchmark scenario in production.';
    const longSentence = `${firstClause}, ${secondClause}`;
    assert.ok(longSentence.length < 300);

    const extraLong = `${firstClause} with additional latency metrics, ${secondClause} Moreover, every subsystem stayed responsive under heavy sustained load during peak hours.`;
    assert.ok(extraLong.length > MAX_CHUNK_CHARS);

    const chunks = splitSentences(extraLong, 'en');
    assert.ok(chunks.length >= 2);
    for (const chunk of chunks) {
      assert.ok(chunk.length <= MAX_CHUNK_CHARS, `Chunk exceeded ${MAX_CHUNK_CHARS}: ${chunk.length}`);
    }
    assert.ok(chunks.some((c) => c.includes('1,000,000')));
    assert.ok(chunks.some((c) => c.includes('12:30')));
  });

  it('splits unpunctuated > 260 char English and space-less ja/zh/th text via word/grapheme Intl.Segmenter', () => {
    const longUnpunctuatedEn =
      'word '.repeat(75).trim() + '.';
    const enChunks = splitSentences(longUnpunctuatedEn, 'en');
    assert.ok(enChunks.length >= 2);
    for (const c of enChunks) {
      assert.ok(c.length <= MAX_CHUNK_CHARS);
    }

    const longJa = 'これは日本語のとても長い文章のテストです'.repeat(20);
    assert.ok(longJa.length > MAX_CHUNK_CHARS);
    const jaChunks = splitSentences(longJa, 'ja');
    assert.ok(jaChunks.length >= 2);
    for (const c of jaChunks) {
      assert.ok(c.length <= MAX_CHUNK_CHARS);
      assert.ok(c.length > 0);
    }
    assert.equal(jaChunks.join(''), longJa);

    const longZh = '这是一个非常长的没有标点符号的中文句子测试'.repeat(20);
    const zhChunks = splitSentences(longZh, 'zh-CN');
    assert.ok(zhChunks.length >= 2);
    for (const c of zhChunks) {
      assert.ok(c.length <= MAX_CHUNK_CHARS);
    }
    assert.equal(zhChunks.join(''), longZh);

    const longTh = 'วันนี้อากาศดีมากเลยครับผมอยากไปเดินเล่นที่สวนสาธารณะ'.repeat(10);
    const thChunks = splitSentences(longTh, 'th');
    assert.ok(thChunks.length >= 2);
    for (const c of thChunks) {
      assert.ok(c.length <= MAX_CHUNK_CHARS);
    }

    // Single unbroken token > 260 chars (emoji + latin grapheme fallback)
    const unbreakable = '😀'.repeat(160);
    const graphemeChunks = splitSentences(unbreakable, 'en');
    assert.ok(graphemeChunks.length >= 2);
    for (const c of graphemeChunks) {
      assert.ok(c.length <= MAX_CHUNK_CHARS);
      assert.equal(c.replaceAll('😀', ''), '');
    }
    assert.equal(graphemeChunks.join(''), unbreakable);

    // Pathological single grapheme cluster > 260 UTF-16 code units (Zalgo + ZWJ surrogate cluster)
    const zalgoCluster = 'a' + '\u0301'.repeat(300);
    const zalgoChunks = splitSentences(zalgoCluster, 'en');
    assert.ok(zalgoChunks.length >= 2);
    for (const c of zalgoChunks) {
      assert.ok(c.length <= MAX_CHUNK_CHARS);
    }
    assert.equal(zalgoChunks.join(''), zalgoCluster);

    const zwjCluster = '👨' + '\u200D👩'.repeat(140);
    assert.ok(zwjCluster.length > MAX_CHUNK_CHARS);
    const zwjChunks = splitSentences(zwjCluster, 'en');
    assert.ok(zwjChunks.length >= 2);
    for (const c of zwjChunks) {
      assert.ok(c.length <= MAX_CHUNK_CHARS);
      // Verify no lone UTF-16 surrogates produced when hard-slicing
      assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(c), false);
    }
    assert.equal(zwjChunks.join(''), zwjCluster);
  });
});

describe('ProsodySpec, SSML & DocumentModel Builder', () => {
  it('produces exact distinct ProsodySpec values across all block kinds and punctuation', () => {
    assert.deepEqual(getProsodyForChunk('h1', { text: 'Main Title', isBlockEnd: true }), {
      pauseBeforeMs: 250,
      pauseAfterMs: 700,
      rateMultiplier: 0.92,
      pitchSemitones: 1.0,
      emphasis: 'strong',
    });

    assert.deepEqual(getProsodyForChunk('h2', { text: 'Section', isBlockEnd: true }), {
      pauseBeforeMs: 200,
      pauseAfterMs: 550,
      rateMultiplier: 0.94,
      pitchSemitones: 0.6,
      emphasis: 'moderate',
    });

    assert.deepEqual(getProsodyForChunk('h3', { text: 'Subsection', isBlockEnd: true }), {
      pauseBeforeMs: 180,
      pauseAfterMs: 500,
      rateMultiplier: 0.96,
      pitchSemitones: 0.4,
      emphasis: 'moderate',
    });

    for (const kind of ['h4', 'h5', 'h6'] as const) {
      assert.deepEqual(getProsodyForChunk(kind, { text: 'Deep', isBlockEnd: true }), {
        pauseBeforeMs: 150,
        pauseAfterMs: 450,
        rateMultiplier: 0.97,
        pitchSemitones: 0.25,
        emphasis: 'moderate',
      });
    }

    assert.deepEqual(getProsodyForChunk('p', { text: 'Plain sentence.', isBlockEnd: false }), {
      pauseBeforeMs: 0,
      pauseAfterMs: 140,
      rateMultiplier: 1.0,
      pitchSemitones: 0.0,
      emphasis: 'none',
    });
    assert.equal(
      getProsodyForChunk('p', { text: 'Is this clear?', isBlockEnd: false }).pauseAfterMs,
      200,
    );
    assert.equal(
      getProsodyForChunk('p', { text: 'Watch out!', isBlockEnd: false }).pauseAfterMs,
      200,
    );
    assert.equal(
      getProsodyForChunk('p', { text: 'Consider this:', isBlockEnd: false }).pauseAfterMs,
      180,
    );
    assert.equal(
      getProsodyForChunk('p', { text: 'First clause;', isBlockEnd: false }).pauseAfterMs,
      180,
    );
    assert.equal(
      getProsodyForChunk('p', { text: 'Question at end?', isBlockEnd: true }).pauseAfterMs,
      420,
    );

    assert.deepEqual(
      getProsodyForChunk('blockquote', { text: 'Mid quote.', isBlockEnd: false }),
      {
        pauseBeforeMs: 250,
        pauseAfterMs: 180,
        rateMultiplier: 0.95,
        pitchSemitones: -0.5,
        emphasis: 'none',
      },
    );
    assert.equal(
      getProsodyForChunk('blockquote', { text: 'Final quote.', isBlockEnd: true }).pauseAfterMs,
      480,
    );

    assert.deepEqual(
      getProsodyForChunk('li', { text: 'First part.', isBlockEnd: false, isListEnd: false }),
      {
        pauseBeforeMs: 100,
        pauseAfterMs: 140,
        rateMultiplier: 0.98,
        pitchSemitones: 0.0,
        emphasis: 'none',
      },
    );
    assert.equal(
      getProsodyForChunk('li', { text: 'Item one.', isBlockEnd: true, isListEnd: false })
        .pauseAfterMs,
      320,
    );
    assert.equal(
      getProsodyForChunk('li', { text: 'Last item.', isBlockEnd: true, isListEnd: true })
        .pauseAfterMs,
      420,
    );

    assert.deepEqual(
      getProsodyForChunk('figcaption', { text: 'Figure 1.', isBlockEnd: false }),
      {
        pauseBeforeMs: 180,
        pauseAfterMs: 160,
        rateMultiplier: 0.96,
        pitchSemitones: -0.3,
        emphasis: 'none',
      },
    );
    assert.equal(
      getProsodyForChunk('figcaption', { text: 'Source: Lab.', isBlockEnd: true }).pauseAfterMs,
      420,
    );
  });

  it('escapes XML entities, omits rate attribute, and gates <emphasis> on includeEmphasis', () => {
    const h1Prosody = getProsodyForChunk('h1', { text: 'Heading', isBlockEnd: true });
    const ssmlDefault = buildChunkSsml('A & B < C > D "E" \'F\'', h1Prosody);
    assert.equal(
      ssmlDefault,
      '<speak><prosody pitch="+1.0st">A &amp; B &lt; C &gt; D &quot;E&quot; &apos;F&apos;</prosody></speak>',
    );
    assert.equal(ssmlDefault.includes('rate='), false);
    assert.equal(ssmlDefault.includes('<emphasis'), false);

    const ssmlEmphasis = buildChunkSsml('Important Title', h1Prosody, {
      includeEmphasis: true,
    });
    assert.equal(
      ssmlEmphasis,
      '<speak><prosody pitch="+1.0st"><emphasis level="strong">Important Title</emphasis></prosody></speak>',
    );
    assert.equal(ssmlEmphasis.includes('rate='), false);

    const pProsody = getProsodyForChunk('p', { text: 'Body text.', isBlockEnd: true });
    const pSsml = buildChunkSsml('Body text.', pProsody, { includeEmphasis: true });
    assert.equal(pSsml, '<speak><prosody pitch="0st">Body text.</prosody></speak>');
    assert.equal(pSsml.includes('<emphasis'), false);

    // Illegal XML 1.0 C0 control chars stripped while preserving tab/newline & entities
    const dirtySsml = buildChunkSsml('Hi\u0000\u0007\u0008\u000B\u000C\u001F &\t<ok>', pProsody);
    assert.equal(
      dirtySsml,
      '<speak><prosody pitch="0st">Hi &amp;\t&lt;ok&gt;</prosody></speak>',
    );
  });

  it('builds DocumentModel with outline, per-block language overrides, word counts, and CJK duration estimation', () => {
    const blocks: RawBlock[] = [
      { kind: 'h1', text: 'Overview' },
      { kind: 'p', text: 'Is this working? Yes, it works.' },
      { kind: 'h2', text: 'Quote & List' },
      { kind: 'blockquote', text: 'Read with care. Pause naturally.' },
      { kind: 'li', text: 'First item', listIndex: 1 },
      { kind: 'li', text: 'Final item', listIndex: 2, isListEnd: true },
      { kind: 'p', text: 'これは日本語のとても長い文章のテストです' },
      { kind: 'figcaption', text: 'Caption text.' },
    ];

    const primaryLanguage: LanguageDetectionResult = {
      language: 'en-US',
      baseLanguage: 'en',
      source: 'chrome-i18n',
      confidence: 92,
      isReliable: true,
    };

    const doc = buildDocumentModel({
      docId: 'doc_1',
      title: 'Overview',
      url: 'https://example.com/post',
      sourceType: 'article',
      byline: 'Jane Doe',
      blocks,
      primaryLanguage,
      blockLanguages: { blk_6: 'ja-JP' },
    });

    assert.equal(doc.docId, 'doc_1');
    assert.equal(doc.byline, 'Jane Doe');
    assert.deepEqual(doc.detectedLanguages, ['en-US', 'ja-JP']);
    assert.equal(doc.blocks.length, 8);
    assert.equal(doc.blocks[0].id, 'blk_0');
    assert.equal(doc.blocks[0].headingLevel, 1);
    assert.equal(doc.blocks[6].lang, 'ja-JP');

    assert.deepEqual(doc.outline, [
      { blockId: 'blk_0', chunkIndex: 0, level: 1, title: 'Overview' },
      { blockId: 'blk_2', chunkIndex: 3, level: 2, title: 'Quote & List' },
    ]);

    // Chunk 1 ("Is this working?") is non-end p ending with '?' -> pauseAfterMs 200
    assert.equal(doc.chunks[1].text, 'Is this working?');
    assert.equal(doc.chunks[1].isBlockStart, true);
    assert.equal(doc.chunks[1].isBlockEnd, false);
    assert.equal(doc.chunks[1].prosody.pauseAfterMs, 200);

    // Chunk 2 ("Yes, it works.") is end of blk_1 -> pauseAfterMs 420
    assert.equal(doc.chunks[2].isBlockEnd, true);
    assert.equal(doc.chunks[2].prosody.pauseAfterMs, 420);

    // Check list items pause differences
    const liChunks = doc.chunks.filter((c) => c.blockKind === 'li');
    assert.equal(liChunks.length, 2);
    assert.equal(liChunks[0].prosody.pauseAfterMs, 320);
    assert.equal(liChunks[1].prosody.pauseAfterMs, 420);

    // Check Japanese chunk CJK word & duration heuristic
    const jaChunk = doc.chunks.find((c) => c.lang === 'ja-JP');
    assert.ok(jaChunk);
    assert.ok(jaChunk.wordCount >= 3);
    assert.ok(jaChunk.estimatedDurationMs > 1000);

    assert.equal(
      doc.totalWords,
      doc.chunks.reduce((sum, c) => sum + c.wordCount, 0),
    );
    assert.equal(
      doc.estimatedTotalMsAt1x,
      doc.chunks.reduce((sum, c) => sum + c.estimatedDurationMs, 0),
    );
  });

  it('does not bleed blockLanguages overrides across skipped empty RawBlocks', () => {
    const primaryLanguage: LanguageDetectionResult = {
      language: 'en-US',
      baseLanguage: 'en',
      source: 'chrome-i18n',
      confidence: 95,
      isReliable: true,
    };

    const doc = buildDocumentModel({
      docId: 'doc_skip',
      title: 'Skip Test',
      url: 'https://example.com/skip',
      sourceType: 'article',
      blocks: [
        { kind: 'p', text: '   \n\t  ' }, // rawIdx 0 (skipped)
        { kind: 'p', text: 'Bonjour tout le monde, ceci est en français.' }, // rawIdx 1 -> semantic blk_0
        { kind: 'p', text: 'Back to English paragraph.' }, // rawIdx 2 -> semantic blk_1
      ],
      primaryLanguage,
      blockLanguages: { blk_1: 'fr-FR' },
    });

    assert.equal(doc.blocks.length, 2);
    assert.equal(doc.blocks[0].id, 'blk_0');
    assert.equal(doc.blocks[0].lang, 'fr-FR');
    assert.equal(doc.chunks[0].lang, 'fr-FR');

    // Semantic blk_1 (rawIdx 2) must NOT inherit rawIdx 1's blk_1 override
    assert.equal(doc.blocks[1].id, 'blk_1');
    assert.equal(doc.blocks[1].lang, undefined);
    assert.equal(doc.chunks[1].lang, 'en-US');
    assert.deepEqual(doc.detectedLanguages, ['en-US', 'fr-FR'].reverse());
  });
});
