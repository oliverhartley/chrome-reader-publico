import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

import {
  extractFromClipboardHtml,
  extractFromHtmlDocument,
  extractFromMarkdown,
  looksLikeMarkdown,
  stripMarkdownInlineSyntax,
} from '../../src/desktop/markdown-extractor.js';
import { detectDocumentAndBlockLanguages } from '../../src/language/language-detector.js';
import { detectLanguageOffline } from '../../src/language/offline-detector.js';
import { resolveVoiceForLanguage } from '../../src/language/voice-mapper.js';
import { buildDocumentModel } from '../../src/parsing/prosody-builder.js';
import { MAX_CHUNK_CHARS } from '../../src/shared/constants.js';
import type { RawBlock, VoiceInfo } from '../../src/shared/types.js';

describe('Offline Language Detection (offline-detector.ts + language-detector.ts)', () => {
  it('returns unreliable/empty candidates for empty, numeric, or too-short inputs', async () => {
    for (const input of ['', '   \n\t ', '12345 67890!', 'ok', 'hi', 'a b']) {
      const res = await detectLanguageOffline(input);
      assert.equal(res.isReliable, false, `Expected unreliable for ${JSON.stringify(input)}`);
    }
    assert.deepEqual(await detectLanguageOffline(''), { isReliable: false, languages: [] });
    assert.deepEqual(await detectLanguageOffline('987654321'), { isReliable: false, languages: [] });

    // detectDocumentAndBlockLanguages falls back to <html lang> or en-US on short/empty text
    const withHtmlLang = await detectDocumentAndBlockLanguages(
      [{ kind: 'p', text: 'OK' }],
      'es-MX',
      { detectFn: detectLanguageOffline },
    );
    assert.equal(withHtmlLang.primaryLanguage.language, 'es-MX');
    assert.equal(withHtmlLang.primaryLanguage.source, 'html-lang');

    const withNoLang = await detectDocumentAndBlockLanguages(
      [{ kind: 'p', text: 'OK' }],
      undefined,
      { detectFn: detectLanguageOffline },
    );
    assert.equal(withNoLang.primaryLanguage.language, 'en-US');
    assert.equal(withNoLang.primaryLanguage.source, 'default');
  });

  it('detects English, Spanish, French, German, Portuguese, Japanese, Korean, Chinese, Arabic, and Russian accurately', async () => {
    const samples: Array<{ expectedBase: string; expectedExact?: string; text: string }> = [
      {
        expectedBase: 'en',
        text: 'Modern desktop reading software extracts clean prose from web articles and PDF documents while filtering navigation clutter.',
      },
      {
        expectedBase: 'es',
        text: 'La lectura en voz alta transforma artículos complejos en audio natural para mejorar la comprensión durante el trabajo diario.',
      },
      {
        expectedBase: 'fr',
        text: "L'architecture logicielle permet d'extraire les paragraphes principaux d'un document tout en préservant la structure du texte.",
      },
      {
        expectedBase: 'de',
        text: 'Die strukturierte Sprachausgabe erkennt Überschriften, Listen und Zitate automatisch und sorgt für eine natürliche Betonung.',
      },
      {
        expectedBase: 'pt',
        text: 'A ferramenta de leitura automática identifica o idioma do documento e organiza as pausas entre parágrafos com grande precisão.',
      },
      {
        expectedBase: 'ja',
        expectedExact: 'ja',
        text: 'このデスクトップアプリケーションは、記事やマークダウン文書から自然な日本語の音声読み上げを実現します。',
      },
      {
        expectedBase: 'ko',
        expectedExact: 'ko',
        text: '이 데스크톱 읽기 도구는 웹 문서와 PDF 파일에서 본문 텍스트를 깔끔하게 추출하여 자연스럽게 읽어줍니다.',
      },
      {
        expectedBase: 'zh',
        expectedExact: 'zh-CN',
        text: '这个桌面阅读应用可以从网页文章、文档和本地文件中提取清晰的正文内容，并通过自然的语音朗读出来。',
      },
      {
        expectedBase: 'zh',
        expectedExact: 'zh-TW',
        text: '這個桌面閱讀應用可以從網頁文章與本地文件中提取清晰的結構化內容，並提供流暢的語音朗讀體驗。',
      },
      {
        expectedBase: 'ar',
        expectedExact: 'ar',
        text: 'يقوم هذا التطبيق باستخراج النصوص العربية الواضحة من المقالات والملفات وقراءتها بصوت طبيعي ومريح للمستخدم.',
      },
      {
        expectedBase: 'ru',
        expectedExact: 'ru',
        text: 'Это настольное приложение извлекает основной текст из статей и документов и читает его вслух с естественными паузами.',
      },
    ];

    for (const sample of samples) {
      const detected = await detectLanguageOffline(sample.text);
      assert.equal(
        detected.isReliable,
        true,
        `Expected reliable detection for ${sample.expectedExact ?? sample.expectedBase}: ${JSON.stringify(detected)}`,
      );
      assert.ok(detected.languages.length > 0);
      const top = detected.languages[0];
      assert.ok(top.percentage >= 50, `Low confidence ${top.percentage} for ${sample.expectedBase}`);
      if (sample.expectedExact) {
        assert.equal(top.language, sample.expectedExact);
      } else {
        assert.equal(top.language.split('-')[0], sample.expectedBase);
      }

      const docLang = await detectDocumentAndBlockLanguages(
        [{ kind: 'p', text: sample.text }],
        undefined,
        { perParagraph: false, detectFn: detectLanguageOffline },
      );
      assert.equal(docLang.primaryLanguage.baseLanguage, sample.expectedBase);
      assert.equal(docLang.primaryLanguage.source, 'chrome-i18n');
    }
  });

  it('handles mixed-language documents with conservative per-paragraph switching and voice mapping', async () => {
    const blocks: RawBlock[] = [
      { kind: 'h1', headingLevel: 1, text: 'Multilingual Architecture Briefing' },
      {
        kind: 'p',
        text: 'Our primary engineering specification is written in English so distributed engineering teams can review every architectural requirement, performance benchmark, and accessibility standard carefully across every desktop platform.',
      },
      {
        kind: 'p',
        text: 'This additional English paragraph ensures English remains the dominant primary language of the overall document even when selected sections quote other languages.',
      },
      {
        kind: 'p',
        // Short phrase (< 40 alphabetic chars) must NOT switch paragraph language
        text: '¡Buenos días, equipo!',
      },
      {
        kind: 'p',
        text: 'Esta sección describe cómo el sistema procesa párrafos completos en español con gran claridad y pausas naturales para el oyente.',
      },
      {
        kind: 'p',
        text: 'この日本語の段落は四十文字以上の十分な長さがあるため、自動的に日本語の音声へ切り替わることが期待されます。',
      },
      {
        kind: 'p',
        text: "Cette section explique comment l'application détecte les paragraphes en français lorsque la confiance et la longueur sont suffisantes.",
      },
    ];

    const detected = await detectDocumentAndBlockLanguages(blocks, undefined, {
      perParagraph: true,
      detectFn: detectLanguageOffline,
    });

    assert.equal(detected.primaryLanguage.baseLanguage, 'en');
    assert.equal(detected.blockLanguages.blk_3, undefined);
    assert.equal(detected.blockLanguages.blk_4, 'es');
    assert.equal(detected.blockLanguages.blk_5, 'ja');
    assert.equal(detected.blockLanguages.blk_6, 'fr');

    const model = buildDocumentModel({
      docId: 'doc-mixed-offline',
      title: 'Multilingual Architecture Briefing',
      url: 'file:///tmp/mixed.md',
      sourceType: 'paste',
      blocks,
      primaryLanguage: detected.primaryLanguage,
      blockLanguages: detected.blockLanguages,
    });

    assert.ok(model.detectedLanguages.includes('en'));
    assert.ok(model.detectedLanguages.includes('es'));
    assert.ok(model.detectedLanguages.includes('ja'));
    assert.ok(model.detectedLanguages.includes('fr'));

    const catalog: VoiceInfo[] = [
      { id: 'Samantha', name: 'Samantha', lang: 'en-US', engine: 'web-speech', qualityScore: 70, supportsSsmlProsody: false, supportsSsmlEmphasis: false },
      { id: 'Monica', name: 'Monica', lang: 'es-ES', engine: 'web-speech', qualityScore: 70, supportsSsmlProsody: false, supportsSsmlEmphasis: false },
      { id: 'Kyoko', name: 'Kyoko', lang: 'ja-JP', engine: 'web-speech', qualityScore: 70, supportsSsmlProsody: false, supportsSsmlEmphasis: false },
      { id: 'Thomas', name: 'Thomas', lang: 'fr-FR', engine: 'web-speech', qualityScore: 70, supportsSsmlProsody: false, supportsSsmlEmphasis: false },
    ];

    const esChunk = model.chunks.find((c) => c.blockId === 'blk_4');
    const jaChunk = model.chunks.find((c) => c.blockId === 'blk_5');
    const frChunk = model.chunks.find((c) => c.blockId === 'blk_6');
    assert.ok(esChunk && jaChunk && frChunk);
    assert.equal(resolveVoiceForLanguage(esChunk.lang, catalog, {}).voiceId, 'Monica');
    assert.equal(resolveVoiceForLanguage(jaChunk.lang, catalog, {}).voiceId, 'Kyoko');
    assert.equal(resolveVoiceForLanguage(frChunk.lang, catalog, {}).voiceId, 'Thomas');

    const noSwitch = await detectDocumentAndBlockLanguages(blocks, undefined, {
      perParagraph: false,
      detectFn: detectLanguageOffline,
    });
    assert.deepEqual(noSwitch.blockLanguages, {});
  });
});

describe('Markdown Extraction, Outline, Prosody & Rich HTML Cleanup (markdown-extractor.ts)', () => {
  it('distinguishes Markdown documents from plain prose via looksLikeMarkdown', () => {
    assert.equal(looksLikeMarkdown(''), false);
    assert.equal(looksLikeMarkdown('Just a normal sentence.\nAnother regular line.'), false);
    assert.equal(looksLikeMarkdown('# Heading One\n\nParagraph text.'), true);
    assert.equal(looksLikeMarkdown('Setext Title\n============\n\nBody text.'), true);
    assert.equal(looksLikeMarkdown('Read [this guide](https://example.com/guide) carefully.'), true);
    assert.equal(looksLikeMarkdown('```ts\nconst x = 1;\n```'), true);
    assert.equal(looksLikeMarkdown('- First item\n- Second item'), true);
  });

  it('extracts ATX/Setext headings, lists, blockquotes, cleans inline syntax, suppresses fenced code, and builds prosody + outline', async () => {
    const markdown = [
      '---',
      'title: "Desktop Reader Specification"',
      'author: Ada Lovelace',
      '---',
      '',
      'Desktop Reader Architecture',
      '===========================',
      '',
      'Introduction Section',
      '--------------------',
      '',
      'Dr. Smith read the **complete** *specification* over `HTTP` [1] and tested [balanced links](https://example.org/spec_(v2)?ref=1) with [ref-guide][docs-ref] [citation needed].',
      'Avoid `const rate = clamp(1.2, 0.75, 2.5);` and <https://autolink.example.org/hidden> while keeping v2.4.1 and 3.14 p.m. intact!',
      '',
      '[docs-ref]: https://example.org/reference-target',
      '',
      '```typescript',
      'function neverSpoken() {',
      '  return "CODE_BLOCK_SECRET_MARKER";',
      '}',
      '```',
      '',
      '~~~bash',
      'echo "TILDE_FENCE_SHOULD_NOT_BE_READ"',
      '~~~',
      '',
      '> Always keep **editorial focus** when reading blockquotes [edit].',
      '',
      '### Core Checklist ###',
      '',
      '- [x] Parse headings into the **outline**',
      '- [ ] Continue wrapped list',
      '  items cleanly across lines',
      '1. Verify `HTTP` prose survives inline backtick filtering.',
      '',
      '![Architecture flow diagram](diagram.png)',
      '',
    ].join('\n');

    const extracted = extractFromMarkdown(markdown);
    assert.equal(extracted.isMarkdown, true);
    assert.equal(extracted.title, 'Desktop Reader Specification');

    // Verify fenced code blocks and reference link definitions are completely absent
    const allBlockText = extracted.blocks.map((b) => b.text).join('\n');
    assert.equal(allBlockText.includes('CODE_BLOCK_SECRET_MARKER'), false);
    assert.equal(allBlockText.includes('TILDE_FENCE_SHOULD_NOT_BE_READ'), false);
    assert.equal(allBlockText.includes('https://'), false);
    assert.equal(allBlockText.includes('reference-target'), false);
    assert.equal(allBlockText.includes('**'), false);
    assert.equal(allBlockText.includes('[1]'), false);
    assert.equal(allBlockText.includes('[citation needed]'), false);
    assert.equal(allBlockText.includes('[edit]'), false);
    assert.equal(allBlockText.includes('const rate'), false);

    assert.ok(allBlockText.includes('balanced links'));
    assert.ok(allBlockText.includes('ref-guide'));
    assert.ok(allBlockText.includes('HTTP'));
    assert.ok(allBlockText.includes('v2.4.1'));
    assert.ok(allBlockText.includes('3.14 p.m.'));
    assert.ok(allBlockText.includes('Architecture flow diagram'));
    assert.ok(allBlockText.includes('Continue wrapped list items cleanly across lines'));

    // Verify block types & list indices
    assert.equal(extracted.blocks[0].kind, 'h1');
    assert.equal(extracted.blocks[0].text, 'Desktop Reader Architecture');
    assert.equal(extracted.blocks[1].kind, 'h2');
    assert.equal(extracted.blocks[1].text, 'Introduction Section');

    const quoteBlock = extracted.blocks.find((b) => b.kind === 'blockquote');
    assert.ok(quoteBlock);
    assert.equal(quoteBlock.text, 'Always keep editorial focus when reading blockquotes.');

    const listBlocks = extracted.blocks.filter((b) => b.kind === 'li');
    assert.equal(listBlocks.length, 3);
    assert.equal(listBlocks[0].listIndex, 1);
    assert.equal(listBlocks[1].listIndex, 2);
    assert.equal(listBlocks[2].listIndex, 3);
    assert.equal(listBlocks[2].isListEnd, true);

    // Run through offline language detection + DocumentModel prosody & abbreviation-safe sentence splitter
    const langResult = await detectDocumentAndBlockLanguages(extracted.blocks, undefined, {
      detectFn: detectLanguageOffline,
    });
    const model = buildDocumentModel({
      docId: 'doc-md-1',
      title: extracted.title,
      url: 'file:///Users/demo/notes.md',
      sourceType: 'paste',
      blocks: extracted.blocks,
      primaryLanguage: langResult.primaryLanguage,
      blockLanguages: langResult.blockLanguages,
    });

    assert.equal(model.primaryLanguage.baseLanguage, 'en');
    assert.deepEqual(
      model.outline.map((item) => ({ level: item.level, title: item.title })),
      [
        { level: 1, title: 'Desktop Reader Architecture' },
        { level: 2, title: 'Introduction Section' },
        { level: 3, title: 'Core Checklist' },
      ],
    );

    // Heading prosody pauses & rate multipliers
    const h1Chunk = model.chunks[model.outline[0].chunkIndex];
    assert.equal(h1Chunk.prosody.pauseBeforeMs, 250);
    assert.equal(h1Chunk.prosody.pauseAfterMs, 700);
    assert.equal(h1Chunk.prosody.rateMultiplier, 0.92);

    // Abbreviation protection kept "Dr. Smith" and "3.14 p.m." in the same sentence
    const drChunk = model.chunks.find((c) => c.text.includes('Dr. Smith'));
    assert.ok(drChunk);
    assert.ok(drChunk.text.includes('balanced links'));
    assert.ok(drChunk.text.includes('ref-guide'));

    for (const chunk of model.chunks) {
      assert.ok(chunk.text.length <= MAX_CHUNK_CHARS);
      assert.equal(/\brate=/.test(chunk.ssml), false);
    }
  });

  it('handles inline cleanup edge cases and non-markdown plain text fallback', () => {
    const cleaned = stripMarkdownInlineSyntax(
      'Check ***bold italic***, ~~old~~, escaped \\*literal\\*, and <!-- hidden comment --> visible<br>text.',
    );
    assert.equal(cleaned, 'Check bold italic, old, escaped *literal*, and visible text.');

    const plain = extractFromMarkdown(
      'Plain Note Title\n\nThis plain text paragraph has no markdown syntax at all.',
    );
    assert.equal(plain.isMarkdown, false);
    assert.equal(plain.blocks[0].kind, 'p');
    assert.equal(plain.blocks[1].kind, 'p');
  });

  it('extracts clipboard rich HTML and full HTML documents cleanly', () => {
    const dom = new JSDOM('<!doctype html><html><body></body></html>');
    const parser = new dom.window.DOMParser();
    const prevDomParser = (globalThis as Record<string, unknown>).DOMParser;
    (globalThis as Record<string, unknown>).DOMParser = dom.window.DOMParser;

    try {
      const clip = extractFromClipboardHtml(
        `<!doctype html><html lang="fr"><body>
          <nav>Skip navigation</nav>
          <p class="title">Rapport Technique</p>
          <p>Voici un paragraphe copié depuis le navigateur avec <strong>emphase</strong> [1].</p>
          <ul><li>Premier point</li><li>Deuxième point</li></ul>
        </body></html>`,
        { domParser: parser },
      );
      assert.equal(clip.htmlLang, 'fr');
      assert.equal(clip.title, 'Rapport Technique');
      assert.equal(clip.blocks[0].kind, 'h1');
      assert.equal(clip.blocks.some((b) => b.text.includes('Skip navigation')), false);
      assert.equal(clip.blocks.some((b) => b.kind === 'li'), true);

      const htmlDoc = extractFromHtmlDocument(
        `<!doctype html><html lang="en">
          <head><title>Web Article Fixture</title></head>
          <body>
            <header><nav>Top Nav</nav></header>
            <main><article>
              <h1>Web Article Fixture</h1>
              <p>First long article paragraph explaining how desktop extraction removes navigation and cookie banners while retaining main prose.</p>
              <p>Second detailed paragraph validating Readability extraction inside standalone macOS runtime tests.</p>
            </article></main>
            <footer>Copyright footer</footer>
          </body>
        </html>`,
        'https://example.com/desktop-article',
      );
      assert.equal(htmlDoc.title, 'Web Article Fixture');
      assert.ok(htmlDoc.blocks.some((b) => b.text.includes('Readability extraction')));
      assert.equal(htmlDoc.blocks.some((b) => b.text.includes('Top Nav')), false);
    } finally {
      if (prevDomParser === undefined) {
        delete (globalThis as Record<string, unknown>).DOMParser;
      } else {
        (globalThis as Record<string, unknown>).DOMParser = prevDomParser;
      }
    }
  });
});
