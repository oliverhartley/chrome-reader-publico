import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';

import { runPageExtraction } from '../../src/content/extract-injected.js';
import { extractGoogleDocs } from '../../src/extraction/gdocs-extractor.js';
import { extractFromPlainText } from '../../src/extraction/paste-extractor.js';
import { extractPdfFromBytes } from '../../src/extraction/pdf-extractor.js';
import { extractSelection } from '../../src/extraction/selection-extractor.js';
import { extractWebArticle } from '../../src/extraction/web-extractor.js';
import { detectDocumentAndBlockLanguages } from '../../src/language/language-detector.js';
import {
  buildChunkSsml,
  buildDocumentModel,
} from '../../src/parsing/prosody-builder.js';
import { splitSentences } from '../../src/parsing/sentence-splitter.js';
import { MAX_CHUNK_CHARS } from '../../src/shared/constants.js';
import type {
  DocumentModel,
  RawBlock,
  SourceType,
  SpeechChunk,
} from '../../src/shared/types.js';

const URL_LEAK_RE = /\b(?:https?|ftp):\/\/|\bwww\./i;
const CITATION_LEAK_RE =
  /\[\s*(?:\d+(?:\s*[-–—,]\s*\d+)*|(?:note|nb|ref|fn)\s*\d+|citation\s+needed|edit|refs?)\s*\]/i;

function assertNoSpokenNoise(chunks: SpeechChunk[], forbiddenSnippets: string[] = []): void {
  assert.ok(chunks.length > 0, 'Expected at least one SpeechChunk');
  for (const chunk of chunks) {
    assert.ok(chunk.text.trim().length > 0, `Chunk ${chunk.index} should not be empty`);
    assert.ok(!URL_LEAK_RE.test(chunk.text), `Raw URL leaked into chunk.text: ${chunk.text}`);
    assert.ok(!URL_LEAK_RE.test(chunk.ssml), `Raw URL leaked into chunk.ssml: ${chunk.ssml}`);
    assert.ok(
      !CITATION_LEAK_RE.test(chunk.text),
      `Citation bracket leaked into chunk.text: ${chunk.text}`,
    );
    assert.ok(
      !CITATION_LEAK_RE.test(chunk.ssml),
      `Citation bracket leaked into chunk.ssml: ${chunk.ssml}`,
    );
    assert.ok(!chunk.text.includes('```'), `Markdown code fence leaked: ${chunk.text}`);
    assert.ok(!chunk.ssml.includes('```'), `Markdown code fence leaked into ssml: ${chunk.ssml}`);
    assert.ok(
      !/<prosody[^>]*\brate=/i.test(chunk.ssml),
      `SSML should omit rate= attribute to avoid double speed scaling: ${chunk.ssml}`,
    );
    for (const snippet of forbiddenSnippets) {
      assert.ok(
        !chunk.text.includes(snippet),
        `Forbidden snippet "${snippet}" leaked into chunk.text: ${chunk.text}`,
      );
      assert.ok(
        !chunk.ssml.includes(snippet),
        `Forbidden snippet "${snippet}" leaked into chunk.ssml: ${chunk.ssml}`,
      );
    }
  }
}

function assertValidOutlineAndIndexes(model: DocumentModel): void {
  let sumWords = 0;
  let sumDuration = 0;

  for (let i = 0; i < model.chunks.length; i += 1) {
    const chunk = model.chunks[i];
    assert.equal(chunk.index, i, 'SpeechChunk.index must be sequential 0..N-1');
    const block = model.blocks[chunk.blockIndex];
    assert.ok(block, `Missing SemanticBlock at index ${chunk.blockIndex}`);
    assert.equal(chunk.blockId, block.id);
    assert.equal(chunk.blockKind, block.kind);
    assert.ok(chunk.estimatedDurationMs > 0);
    sumWords += chunk.wordCount;
    sumDuration += chunk.estimatedDurationMs;
  }

  assert.equal(model.totalWords, sumWords);
  assert.equal(model.estimatedTotalMsAt1x, sumDuration);

  for (const item of model.outline) {
    const firstChunk = model.chunks[item.chunkIndex];
    assert.ok(firstChunk, `Outline chunkIndex ${item.chunkIndex} out of bounds`);
    assert.equal(firstChunk.blockId, item.blockId);
    assert.equal(firstChunk.isBlockStart, true);
    const block = model.blocks.find((b) => b.id === item.blockId);
    assert.ok(block, `Outline blockId ${item.blockId} missing from blocks`);
    assert.equal(block.headingLevel, item.level);
    assert.equal(item.title, block.text);
  }
}

async function routeBlocksToDocumentModel(params: {
  docId: string;
  title: string;
  url: string;
  sourceType: SourceType;
  byline?: string;
  htmlLang?: string;
  blocks: RawBlock[];
  perParagraph?: boolean;
  detectFn?: (text: string) => Promise<{
    isReliable: boolean;
    languages: Array<{ language: string; percentage: number }>;
  }>;
}): Promise<DocumentModel> {
  const { primaryLanguage, blockLanguages } = await detectDocumentAndBlockLanguages(
    params.blocks,
    params.htmlLang,
    {
      perParagraph: params.perParagraph ?? false,
      detectFn:
        params.detectFn ??
        (async () => ({
          isReliable: false,
          languages: [],
        })),
    },
  );

  // Verify splitSentences also handles each block cleanly before full document assembly
  for (const block of params.blocks) {
    const blockLang = primaryLanguage.language;
    const sentences = splitSentences(block.text, blockLang);
    assert.ok(sentences.length >= 1, `Expected >= 1 sentence for block: ${block.text}`);
    for (const s of sentences) {
      assert.ok(
        s.length <= MAX_CHUNK_CHARS,
        `Sentence chunk exceeded ${MAX_CHUNK_CHARS} chars (${s.length}): ${s}`,
      );
    }
  }

  return buildDocumentModel({
    docId: params.docId,
    title: params.title,
    url: params.url,
    sourceType: params.sourceType,
    byline: params.byline,
    blocks: params.blocks,
    primaryLanguage,
    blockLanguages,
  });
}

describe('Acceptance: Extraction -> Noise Filtering -> Parsing -> Prosody', () => {
  it('routes a messy multilingual HTML article through extraction, noise filtering, sentence splitting, and prosody modeling', async () => {
    const messyHtml = `
      <!doctype html>
      <html lang="en-US">
        <head>
          <title>Global Acoustic Research — Annual Review</title>
          <style>.hidden { display: none; }</style>
        </head>
        <body>
          <div class="cookie-consent-banner">Accept all cookies before reading.</div>
          <nav role="navigation">
            <a href="/home">HomeNavToken</a>
            <a href="/about">AboutNavToken</a>
          </nav>
          <header role="banner">Site Masthead Banner Noise</header>
          <main>
            <article>
              <h1>Global Acoustic Research <span class="mw-editsection">[edit]</span></h1>
              <p class="byline">By Dr. Elena Vance</p>

              <h2>1. Field Studies &amp; Citations</h2>
              <p>
                Dr. Elena Vance met Prof. J. R. R. Tolkien in the U.S. at 3.14 p.m. to compare
                acoustic telemetry<sup class="reference">[1]</sup> and field journals [12, 14].
                Further archives sit at https://example.com/telemetry?v=1&amp;mode=full and
                www.archives.example.org/data [citation needed]. Does the model keep &lt;brackets&gt;
                safe &amp; intact [emphasis added]? Yes!
              </p>

              <h3>1.1 Multilingual Field Notes</h3>
              <p>
                In Berlin, researchers noted z.B. Nr. 4 worked reliably, while M. Dupont confirmed
                identical behavior in Lyon (i.e., low latency &lt; 10ms, e.g. over <code>HTTP</code>).
                Avoid calling <code>const res = await fetch("https://secret.example/api");</code>
                during narration.
              </p>

              <pre><code class="language-ts">export function hiddenCodeBlock() {
  return "NEVER_SPEAK_THIS_CODE_BLOCK";
}</code></pre>
              <p>
                Inline prose survives even beside standalone multi-line code:
                <code>
                  lineOne();
                  MULTILINE_INLINE_CODE_LEAK
                </code>
                without losing punctuation.
              </p>

              <h4>1.1.1 Deep Heading Level 4</h4>
              <h5>1.1.1.1 Deep Heading Level 5</h5>
              <h6>1.1.1.1.1 Deep Heading Level 6</h6>

              <blockquote>
                Clear structural pauses separate quotations from surrounding prose [note 2].
                Readability improves when pauses scale with hierarchy.
              </blockquote>

              <ul>
                <li><p>First list item uses <code>TLS</code> without leaking inner paragraph duplication.</p></li>
                <li>Second list item references (https://mirror.example.org/item2) cleanly.</li>
                <li>Third list item closes the list cleanly [12-15].</li>
              </ul>

              <figure>
                <svg><text>SVG_NOISE_TEXT</text></svg>
                <figcaption>Figure 1: Spectrogram across 3.14 kHz harmonics. Check www.fig.example.org.</figcaption>
              </figure>

              <p>
                \`\`\`js
                console.log("FENCED_CODE_LEAK");
                \`\`\`
                Final summary sentence wraps up the review!
              </p>
            </article>
            <aside role="complementary">Related Sponsored Links SidebarNoise</aside>
          </main>
          <footer role="contentinfo">Copyright FooterNoise</footer>
          <script>window.__ignored = "SCRIPT_NOISE";</script>
        </body>
      </html>
    `;

    const dom = new JSDOM(messyHtml, { url: 'https://research.example.org/acoustic-review' });
    const navBefore = dom.window.document.querySelector('nav')?.textContent;

    const extracted = await runPageExtraction({
      mode: 'article',
      doc: dom.window.document,
      url: 'https://research.example.org/acoustic-review',
    });

    // Live page DOM must never be mutated
    assert.equal(dom.window.document.querySelector('nav')?.textContent, navBefore);
    assert.equal(extracted.kind, 'blocks');
    if (extracted.kind !== 'blocks') return;

    assert.equal(extracted.sourceType, 'article');
    assert.equal(extracted.htmlLang, 'en-US');

    const model = await routeBlocksToDocumentModel({
      docId: 'doc-messy-article',
      title: extracted.title,
      url: extracted.url,
      sourceType: extracted.sourceType,
      byline: extracted.byline,
      htmlLang: extracted.htmlLang,
      blocks: extracted.blocks,
      detectFn: async () => ({
        isReliable: true,
        languages: [{ language: 'en', percentage: 98 }],
      }),
    });

    assertValidOutlineAndIndexes(model);

    // 1. Noise must never leak into SpeechChunk.text or ssml
    assertNoSpokenNoise(model.chunks, [
      'HomeNavToken',
      'AboutNavToken',
      'Site Masthead Banner Noise',
      'Accept all cookies',
      'NEVER_SPEAK_THIS_CODE_BLOCK',
      'MULTILINE_INLINE_CODE_LEAK',
      'FENCED_CODE_LEAK',
      'SidebarNoise',
      'FooterNoise',
      'SCRIPT_NOISE',
      'SVG_NOISE_TEXT',
      'const res = await fetch',
      '[edit]',
      '[citation needed]',
      '[note 2]',
    ]);

    const fullSpoken = model.chunks.map((c) => c.text).join(' ');
    // Meaningful inline terms and editorial brackets survive
    assert.match(fullSpoken, /\bHTTP\b/);
    assert.match(fullSpoken, /\bTLS\b/);
    assert.match(fullSpoken, /\[emphasis added\]/);

    // 2. Abbreviations must NOT create broken fragments
    for (const chunk of model.chunks) {
      assert.ok(
        !/\b(?:Dr|Prof|J|R|M|e\.g|i\.e|U\.S|z\.B|Nr)\.$/.test(chunk.text.trim()),
        `Broken sentence fragment ended on abbreviation: "${chunk.text}"`,
      );
      assert.ok(
        !/\b3\.$/.test(chunk.text.trim()),
        `Broken decimal split: "${chunk.text}"`,
      );
    }
    assert.match(fullSpoken, /Dr\. Elena Vance met Prof\. J\. R\. R\. Tolkien in the U\.S\. at 3\.14 p\.m\./);
    assert.match(fullSpoken, /z\.B\. Nr\. 4/);
    assert.match(fullSpoken, /M\. Dupont/);

    // 3. Semantic blocks produce distinct prosody & pauses and no <li><p> duplication
    const h1Chunk = model.chunks.find((c) => c.blockKind === 'h1');
    const h2Chunk = model.chunks.find((c) => c.blockKind === 'h2');
    const h3Chunk = model.chunks.find((c) => c.blockKind === 'h3');
    const h4Chunk = model.chunks.find((c) => c.blockKind === 'h4');
    const h5Chunk = model.chunks.find((c) => c.blockKind === 'h5');
    const h6Chunk = model.chunks.find((c) => c.blockKind === 'h6');
    const pMidChunk = model.chunks.find((c) => c.blockKind === 'p' && !c.isBlockEnd);
    const pQuestionChunk = model.chunks.find(
      (c) => c.blockKind === 'p' && !c.isBlockEnd && c.text.endsWith('?'),
    );
    const pEndChunk = model.chunks.find((c) => c.blockKind === 'p' && c.isBlockEnd);
    const quoteMidChunk = model.chunks.find((c) => c.blockKind === 'blockquote' && !c.isBlockEnd);
    const quoteEndChunk = model.chunks.find((c) => c.blockKind === 'blockquote' && c.isBlockEnd);
    const liChunks = model.chunks.filter((c) => c.blockKind === 'li');
    const figcaptionChunk = model.chunks.find((c) => c.blockKind === 'figcaption');

    assert.ok(h1Chunk && h2Chunk && h3Chunk && h4Chunk && h5Chunk && h6Chunk);
    assert.ok(pMidChunk && pQuestionChunk && pEndChunk);
    assert.ok(quoteMidChunk && quoteEndChunk);
    assert.equal(liChunks.length, 3, 'Expected 3 list item chunks without <li><p> duplication');
    assert.ok(figcaptionChunk);

    // Distinct prosody across semantic block kinds
    assert.ok(h1Chunk.prosody.pauseAfterMs > pEndChunk.prosody.pauseAfterMs);
    assert.ok(h1Chunk.prosody.rateMultiplier < pMidChunk.prosody.rateMultiplier);
    assert.ok(h1Chunk.prosody.pitchSemitones > pMidChunk.prosody.pitchSemitones);
    assert.equal(h1Chunk.prosody.emphasis, 'strong');

    assert.ok(h2Chunk.prosody.pitchSemitones < h1Chunk.prosody.pitchSemitones);
    assert.ok(h2Chunk.prosody.pitchSemitones > pMidChunk.prosody.pitchSemitones);
    assert.ok(h3Chunk.prosody.pauseAfterMs < h2Chunk.prosody.pauseAfterMs);
    assert.ok(h4Chunk.prosody.pauseAfterMs < h3Chunk.prosody.pauseAfterMs);
    assert.equal(h5Chunk.prosody.emphasis, 'moderate');
    assert.equal(h6Chunk.prosody.emphasis, 'moderate');

    assert.ok(pEndChunk.prosody.pauseAfterMs > pMidChunk.prosody.pauseAfterMs);
    assert.ok(pQuestionChunk.prosody.pauseAfterMs > pMidChunk.prosody.pauseAfterMs);
    assert.equal(pMidChunk.prosody.pauseBeforeMs, 0);

    assert.ok(quoteMidChunk.prosody.pauseBeforeMs > 0);
    assert.ok(quoteMidChunk.prosody.pitchSemitones < 0);
    assert.ok(quoteEndChunk.prosody.pauseAfterMs > quoteMidChunk.prosody.pauseAfterMs);

    assert.ok(liChunks[0].prosody.pauseBeforeMs > 0);
    assert.ok(liChunks[0].prosody.rateMultiplier < 1.0);
    assert.ok(liChunks[2].prosody.pauseAfterMs > liChunks[0].prosody.pauseAfterMs);

    assert.ok(figcaptionChunk.prosody.pitchSemitones < 0);
    assert.ok(figcaptionChunk.prosody.pauseBeforeMs > 0);

    // 4. Outline accuracy across h1-h6
    assert.deepEqual(
      model.outline.map((o) => o.level),
      [1, 2, 3, 4, 5, 6],
    );

    // 5. SSML XML escaping & emphasis gating
    const xmlChunk = model.chunks.find((c) => c.text.includes('<brackets>'));
    assert.ok(xmlChunk, 'Expected chunk containing <brackets>');
    assert.match(xmlChunk.ssml, /&lt;brackets&gt;/);
    assert.match(xmlChunk.ssml, /&amp;/);
    assert.ok(!xmlChunk.ssml.includes('<brackets>'));

    const h1SsmlWithEmphasis = buildChunkSsml(h1Chunk.text, h1Chunk.prosody, {
      includeEmphasis: true,
    });
    assert.match(h1SsmlWithEmphasis, /<emphasis level="strong">/);
    assert.ok(!h1Chunk.ssml.includes('<emphasis'));
  });

  it('supports fallback web extraction on sparse div-based non-English pages', async () => {
    const sparseFrenchHtml = `
      <!doctype html>
      <html lang="fr-FR">
        <head><title>Note technique</title></head>
        <body>
          <nav>Menu principal</nav>
          <main>
            <div class="wrapper">
              <div>
                M. Laurent a vérifié la version v2.4.1 (cf. https://intranet.example.fr/spec) [1].
                La latence reste inférieure à 3.14 ms!
              </div>
              <div>
                Mme. Moreau prépare la suite des essais demain à Lyon.
              </div>
            </div>
          </main>
        </body>
      </html>
    `;

    const dom = new JSDOM(sparseFrenchHtml, { url: 'https://intranet.example.fr/note' });
    const extracted = extractWebArticle(dom.window.document, 'https://intranet.example.fr/note');
    assert.equal(extracted.htmlLang, 'fr-FR');
    assert.ok(extracted.blocks.length >= 2);

    const model = await routeBlocksToDocumentModel({
      docId: 'doc-french-fallback',
      title: extracted.title,
      url: 'https://intranet.example.fr/note',
      sourceType: 'article',
      htmlLang: extracted.htmlLang,
      blocks: extracted.blocks,
    });

    assert.equal(model.primaryLanguage.language, 'fr-FR');
    assert.equal(model.primaryLanguage.source, 'html-lang');
    assertNoSpokenNoise(model.chunks, ['Menu principal']);
    const joined = model.chunks.map((c) => c.text).join(' ');
    assert.match(joined, /M\. Laurent/);
    assert.match(joined, /Mme\. Moreau/);
    assert.match(joined, /3\.14 ms!/);
  });

  it('extracts highlighted DOM Range selections first and supports plain-text selection fallback on PDF tabs', async () => {
    const html = `
      <!doctype html>
      <html lang="en-US">
        <head><title>Selection Acceptance Page</title></head>
        <body>
          <article>
            <h1>Unselected Article Title</h1>
            <p id="before">This opening paragraph should not be read.</p>
            <h2 id="sel-start">Selected Heading Two</h2>
            <p id="sel-p">
              Dr. Smith verified https://ignore.example.org/link and cited [3, 4] in the text.
              <pre><code>skip_selected_code();</code></pre>
            </p>
            <blockquote id="sel-end">Quoted selection stays intact and stops before tail.</blockquote>
            <p id="after">Trailing unselected text must be excluded.</p>
          </article>
        </body>
      </html>
    `;

    const dom = new JSDOM(html, { url: 'https://example.org/article' });
    const { document } = dom.window;
    const range = document.createRange();
    range.setStartBefore(document.getElementById('sel-start')!);
    range.setEndAfter(document.getElementById('sel-end')!);
    const selection = dom.window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);

    // mode: 'auto' must prioritize active non-empty DOM selection over full article
    const autoPayload = await runPageExtraction({
      mode: 'auto',
      doc: document,
      url: 'https://example.org/article',
    });

    assert.equal(autoPayload.kind, 'blocks');
    if (autoPayload.kind !== 'blocks') return;
    assert.equal(autoPayload.sourceType, 'selection');

    const model = await routeBlocksToDocumentModel({
      docId: 'doc-dom-selection',
      title: autoPayload.title,
      url: autoPayload.url,
      sourceType: autoPayload.sourceType,
      htmlLang: autoPayload.htmlLang,
      blocks: autoPayload.blocks,
    });

    assertValidOutlineAndIndexes(model);
    assertNoSpokenNoise(model.chunks, [
      'Unselected Article Title',
      'This opening paragraph should not be read',
      'skip_selected_code',
      'Trailing unselected text must be excluded',
    ]);
    assert.deepEqual(
      model.outline.map((o) => ({ level: o.level, title: o.title })),
      [{ level: 2, title: 'Selected Heading Two' }],
    );

    // Fallback selectionText on a Chrome PDF viewer embed (where DOM selection is empty)
    const pdfEmbedDom = new JSDOM(
      `<!doctype html><html><head><title>Report.pdf</title></head><body><embed type="application/x-google-chrome-pdf" src="https://example.org/Report.pdf"></body></html>`,
      { url: 'https://example.org/Report.pdf' },
    );

    const pdfSelectionPayload = await runPageExtraction({
      mode: 'selection',
      doc: pdfEmbedDom.window.document,
      url: 'https://example.org/Report.pdf',
      selectionText:
        'Prof. Ada reviewed www.example.org/pdf-ref [9].\n\n```python\nprint("hidden")\n```\n\nSecond selected paragraph ends cleanly.',
    });

    assert.equal(pdfSelectionPayload.kind, 'blocks');
    if (pdfSelectionPayload.kind !== 'blocks') return;
    assert.equal(pdfSelectionPayload.sourceType, 'selection');

    const pdfSelModel = await routeBlocksToDocumentModel({
      docId: 'doc-pdf-selection-fallback',
      title: pdfSelectionPayload.title,
      url: pdfSelectionPayload.url,
      sourceType: pdfSelectionPayload.sourceType,
      blocks: pdfSelectionPayload.blocks,
    });
    assertNoSpokenNoise(pdfSelModel.chunks, ['print("hidden")']);
    assert.equal(pdfSelModel.blocks.length, 2);

    // Empty selection in explicit selection mode returns EMPTY_CONTENT
    const emptyDom = new JSDOM('<html><body><p>Nothing selected.</p></body></html>');
    const directSel = extractSelection(emptyDom.window.document, 'https://example.org/empty');
    assert.equal(directSel.blocks.length, 0);

    const emptyPayload = await runPageExtraction({
      mode: 'selection',
      doc: emptyDom.window.document,
      url: 'https://example.org/empty',
    });
    assert.equal(emptyPayload.kind, 'error');
    if (emptyPayload.kind === 'error') {
      assert.equal(emptyPayload.errorCode, 'EMPTY_CONTENT');
    }
  });

  it('extracts and parses Google Docs across export HTML, DOCS_modelChunk fallback, and forbidden states', async () => {
    const gdocsUrl = 'https://docs.google.com/document/d/1AbCDefGhI_TestDocId/edit';

    // 1. Primary strategy: Same-origin HTML export with title/subtitle classes and comments
    const exportHtml = `
      <!doctype html>
      <html>
        <head><title>Architecture Plan - Google Docs</title></head>
        <body class="doc-content">
          <p class="title"><span>Architecture Plan</span></p>
          <p class="subtitle"><span>System Design Overview</span></p>
          <p>
            Dr. Kim reviewed the latency budget (see https://docs.internal.example/budget)
            <sup><a href="#cmnt1" id="cmnt_ref1">[a]</a></sup> and noted [1, 2] improvements.
          </p>
          <blockquote>Latency should remain predictable across headings and paragraphs.</blockquote>
          <ul>
            <li>Validate URL stripping across www.gdocs.example.org links.</li>
            <li>Preserve abbreviations like e.g. and U.S. standards.</li>
          </ul>
          <div>
            <p><a href="#cmnt_ref1" id="cmnt1">[a]</a>Reviewer comment: NEVER_SPEAK_COMMENT_BODY</p>
          </div>
        </body>
      </html>
    `;

    const shellDom = new JSDOM('<!doctype html><html lang="en-US"><head><title>Architecture Plan - Google Docs</title></head><body></body></html>', {
      url: gdocsUrl,
    });

    const gdocsExportPayload = await runPageExtraction({
      mode: 'auto',
      doc: shellDom.window.document,
      url: gdocsUrl,
      fetchImpl: (async (input: string | URL | Request) => {
        const target = typeof input === 'string' ? input : input.toString();
        assert.match(target, /\/export\?format=html$/);
        return new Response(exportHtml, {
          status: 200,
          headers: { 'content-type': 'text/html' },
        });
      }) as typeof fetch,
    });

    assert.equal(gdocsExportPayload.kind, 'blocks');
    if (gdocsExportPayload.kind !== 'blocks') return;
    assert.equal(gdocsExportPayload.sourceType, 'gdocs');

    const exportModel = await routeBlocksToDocumentModel({
      docId: 'doc-gdocs-export',
      title: gdocsExportPayload.title,
      url: gdocsExportPayload.url,
      sourceType: gdocsExportPayload.sourceType,
      htmlLang: gdocsExportPayload.htmlLang,
      blocks: gdocsExportPayload.blocks,
    });

    assertValidOutlineAndIndexes(exportModel);
    assertNoSpokenNoise(exportModel.chunks, ['NEVER_SPEAK_COMMENT_BODY', '[a]']);
    assert.deepEqual(
      exportModel.outline.map((o) => ({ level: o.level, title: o.title })),
      [
        { level: 1, title: 'Architecture Plan' },
        { level: 2, title: 'System Design Overview' },
      ],
    );

    // 2. Fallback strategy: /export & /mobilebasic return 403 -> DOCS_modelChunk script extraction
    const modelChunkDom = new JSDOM(
      `<!doctype html><html lang="en-US">
        <head><title>ModelChunk Fallback - Google Docs</title></head>
        <body>
          <script>
            DOCS_modelChunk = [
              {"ty":"is","s":"ModelChunk Heading\\nDr. Rivera inspected https://modelchunk.example/url [4] in the U.S. today."},
              {"ty":"as","st":"paragraph","si":1,"ei":18,"sm":{"ps_hd":1}}
            ];
          </script>
          <script>
            DOCS_modelChunk.push([
              {"ty":"is","s":"\\nSecond paragraph from push keeps e.g. examples intact."}
            ]);
          </script>
        </body>
      </html>`,
      { url: gdocsUrl },
    );

    const gdocsFallbackPayload = await extractGoogleDocs(modelChunkDom.window.document, gdocsUrl, {
      fetchImpl: (async () => new Response('Forbidden', { status: 403 })) as typeof fetch,
    });

    assert.equal(gdocsFallbackPayload.kind, 'blocks');
    if (gdocsFallbackPayload.kind !== 'blocks') return;
    assert.equal(gdocsFallbackPayload.sourceType, 'gdocs');

    const fallbackModel = await routeBlocksToDocumentModel({
      docId: 'doc-gdocs-modelchunk',
      title: gdocsFallbackPayload.title,
      url: gdocsFallbackPayload.url,
      sourceType: gdocsFallbackPayload.sourceType,
      htmlLang: gdocsFallbackPayload.htmlLang,
      blocks: gdocsFallbackPayload.blocks,
    });

    assertValidOutlineAndIndexes(fallbackModel);
    assertNoSpokenNoise(fallbackModel.chunks);
    assert.equal(fallbackModel.outline[0]?.level, 1);
    assert.equal(fallbackModel.outline[0]?.title, 'ModelChunk Heading');
    assert.match(
      fallbackModel.chunks.map((c) => c.text).join(' '),
      /Dr\. Rivera inspected in the U\.S\. today\./,
    );

    // 2b. Secondary strategy: /export?format=html fails -> /mobilebasic succeeds cleanly
    const mobileBasicPayload = await extractGoogleDocs(shellDom.window.document, gdocsUrl, {
      fetchImpl: (async (input: string | URL | Request) => {
        const target = typeof input === 'string' ? input : input.toString();
        if (target.includes('/export?format=html')) {
          return new Response('Unavailable', { status: 500 });
        }
        if (target.includes('/mobilebasic')) {
          return new Response(
            `<!doctype html><html><body><div class="doc-content"><p class="title">Mobile Basic Title</p><p>Dr. Lee tested https://mobile.example/path [8] reliably.</p></div></body></html>`,
            { status: 200, headers: { 'content-type': 'text/html' } },
          );
        }
        return new Response('Not found', { status: 404 });
      }) as typeof fetch,
    });
    assert.equal(mobileBasicPayload.kind, 'blocks');
    if (mobileBasicPayload.kind === 'blocks') {
      const mobileModel = await routeBlocksToDocumentModel({
        docId: 'doc-gdocs-mobilebasic',
        title: mobileBasicPayload.title,
        url: mobileBasicPayload.url,
        sourceType: mobileBasicPayload.sourceType,
        blocks: mobileBasicPayload.blocks,
      });
      assertNoSpokenNoise(mobileModel.chunks);
      assert.equal(mobileModel.outline[0]?.title, 'Mobile Basic Title');
    }

    // 3. Forbidden case: export 403 / login redirect and empty DOCS_modelChunk/DOM -> GDOCS_EXPORT_FORBIDDEN
    const emptyDocsDom = new JSDOM('<!doctype html><html><body><canvas></canvas></body></html>', {
      url: gdocsUrl,
    });
    const forbiddenPayload = await extractGoogleDocs(emptyDocsDom.window.document, gdocsUrl, {
      fetchImpl: (async () => new Response('Forbidden', { status: 403 })) as typeof fetch,
    });

    assert.equal(forbiddenPayload.kind, 'error');
    if (forbiddenPayload.kind === 'error') {
      assert.equal(forbiddenPayload.errorCode, 'GDOCS_EXPORT_FORBIDDEN');
      assert.match(forbiddenPayload.message, /401\/403|export/i);
    }

    // 4. Canvas Google Docs selection mode with empty selection returns clear EMPTY_CONTENT error
    const canvasSelError = await extractGoogleDocs(emptyDocsDom.window.document, gdocsUrl, {
      mode: 'selection',
    });
    assert.equal(canvasSelError.kind, 'error');
    if (canvasSelError.kind === 'error') {
      assert.equal(canvasSelError.errorCode, 'EMPTY_CONTENT');
    }
  });

  it('extracts programmatically generated multi-page two-column PDFs via pdf-lib + pdfjs-dist and builds DocumentModel', async () => {
    const pdfDoc = await PDFDocument.create();
    const regularFont = await pdfDoc.embedFont(StandardFonts.Helvetica);
    const boldFont = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

    const pageWidth = 612;
    const pageHeight = 792;
    const marginColor = rgb(0.3, 0.3, 0.3);
    const bodyColor = rgb(0, 0, 0);

    // Page 1: Full-width title/subtitle + 2-column body with wide gutter + repeating margins
    const p1 = pdfDoc.addPage([pageWidth, pageHeight]);
    p1.drawText('Journal of Acoustic Engineering — Annual Report', {
      x: 50,
      y: 755,
      size: 9,
      font: regularFont,
      color: marginColor,
    });
    p1.drawText('Autonomous Speech Synthesis Systems', {
      x: 50,
      y: 675,
      size: 20,
      font: boldFont,
      color: bodyColor,
    });
    p1.drawText('Architecture and Evaluation', {
      x: 50,
      y: 645,
      size: 14,
      font: boldFont,
      color: bodyColor,
    });

    // Left column (x = 50..260)
    const leftLines = [
      'Dr. Elena Vance tested v2.4.1 in',
      'the U.S. with Prof. J. R. R. Tolkien',
      'across 1024 acoustic trials [1].',
      'See https://example.org/spec for',
      'the full electro-',
      'acoustic dataset at 3.14 kHz.',
    ];
    leftLines.forEach((line, idx) => {
      p1.drawText(line, {
        x: 50,
        y: 590 - idx * 16,
        size: 10.5,
        font: regularFont,
        color: bodyColor,
      });
    });

    // Right column (x = 365..565) — separated by >15% page width gutter (>100pt)
    p1.drawText('• First bullet removes [2] cleanly.', {
      x: 365,
      y: 590,
      size: 10.5,
      font: regularFont,
      color: bodyColor,
    });
    p1.drawText('• Second bullet checks www.test.org.', {
      x: 365,
      y: 568,
      size: 10.5,
      font: regularFont,
      color: bodyColor,
    });
    p1.drawText('• Third bullet concludes column two.', {
      x: 365,
      y: 546,
      size: 10.5,
      font: regularFont,
      color: bodyColor,
    });
    p1.drawText('Column two summary follows bullets.', {
      x: 365,
      y: 518,
      size: 10.5,
      font: regularFont,
      color: bodyColor,
    });

    p1.drawText('Page 1 of 3', {
      x: 270,
      y: 32,
      size: 9,
      font: regularFont,
      color: marginColor,
    });

    // Page 2: Repeating header/footer + standalone bottom page number + abbreviations
    const p2 = pdfDoc.addPage([pageWidth, pageHeight]);
    p2.drawText('Journal of Acoustic Engineering — Annual Report', {
      x: 50,
      y: 755,
      size: 9,
      font: regularFont,
      color: marginColor,
    });
    p2.drawText('Section Two Findings', {
      x: 50,
      y: 660,
      size: 14,
      font: boldFont,
      color: bodyColor,
    });
    p2.drawText('In 2026 researchers noted e.g. low latency and i.e. stable pacing.', {
      x: 50,
      y: 625,
      size: 10.5,
      font: regularFont,
      color: bodyColor,
    });
    p2.drawText('2', {
      x: 300,
      y: 35,
      size: 9,
      font: regularFont,
      color: marginColor,
    });

    // Page 3: Repeating header/footer + exclamation/question punctuation
    const p3 = pdfDoc.addPage([pageWidth, pageHeight]);
    p3.drawText('Journal of Acoustic Engineering — Annual Report', {
      x: 50,
      y: 755,
      size: 9,
      font: regularFont,
      color: marginColor,
    });
    p3.drawText('Does pacing scale cleanly across pages? Yes, it does!', {
      x: 50,
      y: 640,
      size: 10.5,
      font: regularFont,
      color: bodyColor,
    });
    p3.drawText('Page 3 of 3', {
      x: 270,
      y: 32,
      size: 9,
      font: regularFont,
      color: marginColor,
    });

    const pdfBytes = await pdfDoc.save();
    const pdfUrl = 'https://papers.example.org/acoustic-report.pdf';

    // Route through extract-injected PDF byte transport -> decode -> pdfjs-dist extraction
    const pdfTabDom = new JSDOM(
      `<!doctype html><html><head><title>Acoustic Report</title></head><body><embed type="application/pdf" src="${pdfUrl}"></body></html>`,
      { url: pdfUrl },
    );

    const injectedPayload = await runPageExtraction({
      mode: 'auto',
      doc: pdfTabDom.window.document,
      url: pdfUrl,
      fetchImpl: (async () =>
        new Response(new Uint8Array(pdfBytes), {
          status: 200,
          headers: {
            'content-type': 'application/pdf',
            'content-length': String(pdfBytes.byteLength),
          },
        })) as typeof fetch,
    });

    assert.equal(injectedPayload.kind, 'pdf_bytes');
    if (injectedPayload.kind !== 'pdf_bytes') return;
    assert.equal(injectedPayload.byteLength, pdfBytes.byteLength);

    const decodedBytes = new Uint8Array(Buffer.from(injectedPayload.base64, 'base64'));
    const extracted = await extractPdfFromBytes(decodedBytes, injectedPayload.title, pdfUrl, {
      getDocument: (opts) => pdfjsLib.getDocument(opts),
    });

    assert.equal(extracted.kind, 'blocks');
    if (extracted.kind !== 'blocks') return;
    assert.equal(extracted.sourceType, 'pdf');

    const model = await routeBlocksToDocumentModel({
      docId: 'doc-pdf-multi-col',
      title: extracted.title,
      url: extracted.url,
      sourceType: extracted.sourceType,
      blocks: extracted.blocks,
    });

    assertValidOutlineAndIndexes(model);
    assertNoSpokenNoise(model.chunks, [
      'Journal of Acoustic Engineering — Annual Report',
      'Page 1 of 3',
      'Page 3 of 3',
    ]);

    const joined = model.chunks.map((c) => c.text).join(' ');

    // Body numbers preserved while standalone margin page numbers suppressed
    assert.match(joined, /\b1024\b/);
    assert.match(joined, /\b2026\b/);
    assert.ok(!model.chunks.some((c) => c.text.trim() === '2'));

    // Soft-hyphenated line break rejoined cleanly
    assert.match(joined, /\belectroacoustic\b/);

    // Reading order: H1 title -> H2 subtitle -> Left column -> Right column -> Page 2 -> Page 3
    const idxTitle = joined.indexOf('Autonomous Speech Synthesis Systems');
    const idxLeft = joined.indexOf('Dr. Elena Vance');
    const idxRight = joined.indexOf('First bullet removes');
    const idxPage2 = joined.indexOf('Section Two Findings');
    const idxPage3 = joined.indexOf('Does pacing scale cleanly across pages?');

    assert.ok(idxTitle >= 0 && idxLeft > idxTitle && idxRight > idxLeft);
    assert.ok(idxPage2 > idxRight && idxPage3 > idxPage2);

    // Semantic block kinds & outline inferred
    assert.ok(model.outline.some((o) => o.level === 1 && o.title.includes('Autonomous Speech Synthesis Systems')));
    assert.ok(model.outline.some((o) => o.level === 2 && o.title.includes('Architecture and Evaluation')));

    const pdfLiChunks = model.chunks.filter((c) => c.blockKind === 'li');
    assert.equal(pdfLiChunks.length, 3);
    assert.ok(pdfLiChunks[0].prosody.pauseBeforeMs > 0);
    assert.ok(pdfLiChunks[2].prosody.pauseAfterMs > pdfLiChunks[0].prosody.pauseAfterMs);

    // Blank/image-only PDF returns PDF_EMPTY
    const blankPdf = await PDFDocument.create();
    blankPdf.addPage([400, 400]);
    const blankBytes = await blankPdf.save();
    const emptyPdfPayload = await extractPdfFromBytes(
      blankBytes,
      'Scanned.pdf',
      'https://example.org/scanned.pdf',
      { getDocument: (opts) => pdfjsLib.getDocument(opts) },
    );
    assert.equal(emptyPdfPayload.kind, 'error');
    if (emptyPdfPayload.kind === 'error') {
      assert.equal(emptyPdfPayload.errorCode, 'PDF_EMPTY');
    }
  });

  it('splits overlong sentences and space-less CJK runs cleanly while preserving markdown paste structure', async () => {
    const longClauseSentence =
      'When deploying natural read-aloud systems across diverse browser environments, engineers must carefully balance latency, prosodic phrasing, abbreviation protection, and voice selection; furthermore, numeric measurements like 1,000,000 samples at 14:30 UTC must never break mid-token, and every spoken chunk must stay comfortably under the synthesis threshold.';

    const splitEnglish = splitSentences(longClauseSentence, 'en-US');
    assert.ok(splitEnglish.length >= 2, 'Expected overlong sentence to split at clause boundaries');
    for (const piece of splitEnglish) {
      assert.ok(piece.length <= MAX_CHUNK_CHARS, `Chunk exceeded ${MAX_CHUNK_CHARS}: ${piece.length}`);
    }
    const rejoinedEnglish = splitEnglish.join(' ');
    assert.match(rejoinedEnglish, /1,000,000/);
    assert.match(rejoinedEnglish, /14:30/);

    const longJapaneseRun = '音声合成システムは自然な抑揚と適切なポーズを保ちながら長い文章を正確に分割します'.repeat(10);
    const splitJa = splitSentences(longJapaneseRun, 'ja-JP');
    assert.ok(splitJa.length >= 2, 'Expected long Japanese run to split cleanly');
    for (const piece of splitJa) {
      assert.ok(piece.length <= MAX_CHUNK_CHARS, `Japanese chunk exceeded ${MAX_CHUNK_CHARS}: ${piece.length}`);
    }
    assert.equal(splitJa.join(''), longJapaneseRun);

    // Markdown paste route through buildDocumentModel
    const pasted = extractFromPlainText(
      `# Markdown Release Notes\n\n> Quoted summary with https://noise.example.com [5].\n\n\`\`\`bash\necho "SKIP_BASH"\n\`\`\`\n\n- First pasted bullet.\n- Second pasted bullet.`,
    );
    const pasteModel = await routeBlocksToDocumentModel({
      docId: 'doc-paste-md',
      title: pasted.title,
      url: 'paste://local',
      sourceType: 'paste',
      blocks: pasted.blocks,
    });
    assertValidOutlineAndIndexes(pasteModel);
    assertNoSpokenNoise(pasteModel.chunks, ['SKIP_BASH']);
    assert.deepEqual(
      pasteModel.blocks.map((b) => b.kind),
      ['h1', 'blockquote', 'li', 'li'],
    );
  });
});
