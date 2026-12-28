import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import esbuild from 'esbuild';
import { JSDOM } from 'jsdom';
import { PDFDocument, StandardFonts, degrees } from 'pdf-lib';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';

import { MAX_PDF_BYTES } from '../../src/shared/constants.js';
import {
  cleanSpokenText,
  cleanText,
  inferElementHeadingLevel,
  isNoisyInlineCode,
  stripBoilerplateFromRoot,
  walkSemanticBlocks,
} from '../../src/extraction/noise-filter.js';
import { extractWebArticle } from '../../src/extraction/web-extractor.js';
import {
  extractSelection,
  hasEmbeddedIframeInComposedTree,
  hasLiveLightDomSelectionRange,
  hasReadableSelection,
  resolveHighlightableSelectionRanges,
} from '../../src/extraction/selection-extractor.js';
import { extractGoogleDocs } from '../../src/extraction/gdocs-extractor.js';
import { extractPdfFromBytes } from '../../src/extraction/pdf-extractor.js';
import { extractFromPlainText } from '../../src/extraction/paste-extractor.js';
import {
  bytesToBase64,
  runPageExtraction,
} from '../../src/content/extract-injected.js';
import {
  generateEmptyScannedPdf,
  generateSamplePdf,
} from '../fixtures/generate-sample-pdf.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '../..');
const FIXTURES_DIR = path.join(ROOT_DIR, 'tests', 'fixtures');

function readFixture(name: string): string {
  return fs.readFileSync(path.join(FIXTURES_DIR, name), 'utf8');
}

describe('Noise Filtering (noise-filter.ts)', () => {
  it('cleanSpokenText and cleanText strip fenced code, raw URLs, and citation brackets while preserving editorial notes', () => {
    const input =
      'See https://example.com/guide?ref=1&x=2, or www.example.org/docs. ' +
      'Results improved [1] across cohorts [2, 3] and phases [12-15] [12–15] ' +
      '[note 2] [citation needed] [edit] [ref]. ' +
      'However, the quote [emphasis added] refers to (Section 3).\n' +
      '```ts\nconst ignored = () => 42;\n```\n' +
      'Final sentence with “smart quotes” and hy\u00ADphenated words.';

    const cleaned = cleanSpokenText(input);
    assert.equal(cleanText(input), cleaned);

    assert.equal(cleaned.includes('https://'), false);
    assert.equal(cleaned.includes('www.example.org'), false);
    assert.equal(cleaned.includes('const ignored'), false);
    assert.equal(cleaned.includes('[1]'), false);
    assert.equal(cleaned.includes('[2, 3]'), false);
    assert.equal(cleaned.includes('[12-15]'), false);
    assert.equal(cleaned.includes('[12–15]'), false);
    assert.equal(cleaned.includes('[note 2]'), false);
    assert.equal(cleaned.includes('[citation needed]'), false);
    assert.equal(cleaned.includes('[edit]'), false);
    assert.equal(cleaned.includes('[ref]'), false);

    assert.ok(cleaned.includes('[emphasis added]'));
    assert.ok(cleaned.includes('(Section 3)'));
    assert.ok(cleaned.includes('"smart quotes"'));
    assert.ok(cleaned.includes('hyphenated words.'));
    assert.equal(cleanSpokenText('Bonjour : comment ça va ?'), 'Bonjour : comment ça va ?');
  });

  it('strips parenthesized and FTP URLs cleanly without leaving empty parens', () => {
    const text =
      'Download archive (ftp://files.example.com/pkg.tar.gz) or visit (https://example.org) today.';
    const cleaned = cleanSpokenText(text);
    assert.equal(cleaned, 'Download archive or visit today.');
  });

  it('isNoisyInlineCode preserves short readable terms and flags syntax or long tokens', () => {
    const dom = new JSDOM(`<!doctype html><html><body>
      <p>
        <code id="safe-http">HTTP</code>
        <code id="safe-bool">true</code>
        <code id="noisy-fn">compute(a, b)</code>
        <code id="noisy-eq">x = 1;</code>
        <code id="noisy-arrow">a =&gt; b</code>
        <code id="noisy-ns">std::vector</code>
        <code id="noisy-url">https://example.com/api</code>
        <code id="noisy-long">super_long_identifier_without_any_spaces_exceeding_40_chars</code>
        <code id="noisy-multi">line1\nline2</code>
      </p>
      <pre><code id="pre-code">HTTP</code></pre>
    </body></html>`);
    const { document } = dom.window;

    assert.equal(isNoisyInlineCode(document.getElementById('safe-http')!), false);
    assert.equal(isNoisyInlineCode(document.getElementById('safe-bool')!), false);
    assert.equal(isNoisyInlineCode(document.getElementById('noisy-fn')!), true);
    assert.equal(isNoisyInlineCode(document.getElementById('noisy-eq')!), true);
    assert.equal(isNoisyInlineCode(document.getElementById('noisy-arrow')!), true);
    assert.equal(isNoisyInlineCode(document.getElementById('noisy-ns')!), true);
    assert.equal(isNoisyInlineCode(document.getElementById('noisy-url')!), true);
    assert.equal(isNoisyInlineCode(document.getElementById('noisy-long')!), true);
    assert.equal(isNoisyInlineCode(document.getElementById('noisy-multi')!), true);
    assert.equal(isNoisyInlineCode(document.getElementById('pre-code')!), true);
  });

  it('stripBoilerplateFromRoot strips boilerplate without mutating live doc when cloned', () => {
    const html = readFixture('article.html');
    const dom = new JSDOM(html, { url: 'https://example.com/article' });
    const liveDoc = dom.window.document;
    const cloned = liveDoc.cloneNode(true) as Document;

    stripBoilerplateFromRoot(cloned);

    // Cloned DOM had boilerplate removed
    assert.equal(cloned.querySelector('nav'), null);
    assert.equal(cloned.querySelector('aside'), null);
    assert.equal(cloned.querySelector('footer'), null);
    assert.equal(cloned.querySelector('pre'), null);
    assert.equal(cloned.querySelector('.cookie-banner'), null);
    assert.equal(cloned.querySelector('.share-buttons'), null);
    assert.equal(cloned.querySelector('.mw-editsection'), null);

    // Live DOM remained completely untouched
    assert.notEqual(liveDoc.querySelector('nav'), null);
    assert.notEqual(liveDoc.querySelector('aside'), null);
    assert.notEqual(liveDoc.querySelector('footer'), null);
    assert.notEqual(liveDoc.querySelector('pre'), null);
  });

  it('preserves 4-digit years, collapses Word[1][2]next with space, keeps balanced URL parens, guards banner wrappers, and walks deep nested lists', () => {
    // 4-digit years preserved vs 1-3 digit citations stripped; consecutive citations keep space
    const text =
      'Published in [2026] and updated in [1999] or [1999-2026]. ' +
      'Word[1][2]next and alpha[12] [34]beta and tail[3][4]. ' +
      'See https://en.wikipedia.org/wiki/Foo_(bar) for info and (https://en.wikipedia.org/wiki/Baz_(qux)) today. ' +
      'Visit https://en.wikipedia.org/wiki/Alpha_(beta). Next.';
    const cleaned = cleanSpokenText(text);
    assert.ok(cleaned.includes('[2026]'));
    assert.ok(cleaned.includes('[1999]'));
    assert.ok(cleaned.includes('[1999-2026]'));
    assert.ok(cleaned.includes('Word next'));
    assert.ok(cleaned.includes('alpha beta'));
    assert.ok(cleaned.includes('and tail.'));
    assert.equal(cleaned.includes(')'), false, `Orphan ")" remained in: ${cleaned}`);
    assert.ok(cleaned.includes('See for info and today.'));
    assert.ok(cleaned.includes('Visit. Next.'));

    // Banner class wrapper containing <main>/<article> is NOT removed; deep nested lists inside <li> are emitted
    const dom = new JSDOM(`<!doctype html><html><body>
      <div class="share-page-wrapper">
        <div class="cookie-banner">Dismiss cookies</div>
        <main>
          <article>
            <ul>
              <li>
                <div class="wrap">
                  <p>Outer item</p>
                  <div class="inner">
                    <ul>
                      <li>Deep nested item</li>
                    </ul>
                  </div>
                </div>
              </li>
            </ul>
          </article>
        </main>
      </div>
    </body></html>`);
    const cloned = dom.window.document.cloneNode(true) as Document;
    stripBoilerplateFromRoot(cloned);
    assert.equal(cloned.querySelector('.cookie-banner'), null);
    assert.notEqual(cloned.querySelector('main'), null);

    const blocks = walkSemanticBlocks(cloned.body);
    assert.deepEqual(
      blocks.map((b) => ({ kind: b.kind, text: b.text, listIndex: b.listIndex, isListEnd: b.isListEnd })),
      [
        { kind: 'li', text: 'Outer item', listIndex: 1, isListEnd: true },
        { kind: 'li', text: 'Deep nested item', listIndex: 1, isListEnd: true },
      ],
    );
  });

  it('infers ARIA/class headings, bold lead-ins, standalone bold paragraphs, and child headings inside li/blockquote', () => {
    const dom = new JSDOM(`<!doctype html><html><body><main>
      <div id="aria-default" role="heading">Default ARIA Heading</div>
      <div id="aria-clamped-low" role="heading" aria-level="0">Clamped Low</div>
      <div id="aria-clamped-high" role="heading" aria-level="9">Clamped High</div>
      <div id="aria-nested-h" role="heading" aria-level="2"><h3>Nested H3</h3></div>
      <div id="ql-h" class="ql-headline-2">QL Headline Two</div>
      <div id="ql-t" class="ql-title-large">QL Title Large</div>
      <div id="rise-cls" class="block-text__heading"><p>Class Only Rise Heading</p></div>
      <p id="bold-lead"><span><strong>Lead Title</strong></span><br><br>Trailing body sentence here.</p>
      <p id="bold-dot-lead"><strong>Not a heading.</strong><br>Still one paragraph.</p>
      <p id="bold-standalone"><strong>Standalone Bold Heading</strong></p>
      <p>Following paragraph proves bold line is a heading.</p>
      <ul>
        <li><h3>List Heading</h3><p>List item body text.</p></li>
        <li><p>Regular list item.</p></li>
      </ul>
      <blockquote><h4>Quote Title</h4><p>Quoted prose body.</p></blockquote>
      <p id="bold-trailing"><strong>Trailing Bold Only</strong></p>
    </main></body></html>`);

    const doc = dom.window.document;
    assert.equal(inferElementHeadingLevel(doc.getElementById('aria-default')!), 2);
    assert.equal(inferElementHeadingLevel(doc.getElementById('aria-clamped-low')!), 1);
    assert.equal(inferElementHeadingLevel(doc.getElementById('aria-clamped-high')!), 6);
    assert.equal(inferElementHeadingLevel(doc.getElementById('aria-nested-h')!), undefined);
    assert.equal(inferElementHeadingLevel(doc.getElementById('ql-h')!), 2);
    assert.equal(inferElementHeadingLevel(doc.getElementById('ql-t')!), 3);
    assert.equal(inferElementHeadingLevel(doc.getElementById('rise-cls')!), 2);

    const blocks = walkSemanticBlocks(doc.querySelector('main')!);
    assert.deepEqual(
      blocks.map((b) => ({ kind: b.kind, headingLevel: b.headingLevel, text: b.text })),
      [
        { kind: 'h2', headingLevel: 2, text: 'Default ARIA Heading' },
        { kind: 'h1', headingLevel: 1, text: 'Clamped Low' },
        { kind: 'h6', headingLevel: 6, text: 'Clamped High' },
        { kind: 'h3', headingLevel: 3, text: 'Nested H3' },
        { kind: 'h2', headingLevel: 2, text: 'QL Headline Two' },
        { kind: 'h3', headingLevel: 3, text: 'QL Title Large' },
        { kind: 'h2', headingLevel: 2, text: 'Class Only Rise Heading' },
        { kind: 'h3', headingLevel: 3, text: 'Lead Title' },
        { kind: 'p', headingLevel: undefined, text: 'Trailing body sentence here.' },
        { kind: 'p', headingLevel: undefined, text: 'Not a heading. Still one paragraph.' },
        { kind: 'h3', headingLevel: 3, text: 'Standalone Bold Heading' },
        { kind: 'p', headingLevel: undefined, text: 'Following paragraph proves bold line is a heading.' },
        { kind: 'h3', headingLevel: 3, text: 'List Heading' },
        { kind: 'li', headingLevel: undefined, text: 'List item body text.' },
        { kind: 'li', headingLevel: undefined, text: 'Regular list item.' },
        { kind: 'h4', headingLevel: 4, text: 'Quote Title' },
        { kind: 'blockquote', headingLevel: undefined, text: 'Quoted prose body.' },
        { kind: 'p', headingLevel: undefined, text: 'Trailing Bold Only' },
      ],
    );
  });
});

describe('Web Article Extraction (web-extractor.ts)', () => {
  it('extracts semantic blocks from article.html without duplicating nested li>p and strips all spoken noise', () => {
    const html = readFixture('article.html');
    const dom = new JSDOM(html, { url: 'https://example.com/article' });
    const doc = dom.window.document;

    const result = extractWebArticle(doc, 'https://example.com/article');

    assert.equal(result.htmlLang, 'en-US');
    assert.ok(result.title.includes('Understanding Structure-Aware Web Reading'));
    assert.ok(result.byline?.includes('Ada Lovelace'));

    const kinds = result.blocks.map((b) => b.kind);
    assert.ok(kinds.includes('h1'), 'should preserve h1');
    assert.ok(kinds.includes('h2'), 'should preserve h2');
    assert.ok(kinds.includes('h3'), 'should preserve h3');
    assert.ok(kinds.includes('p'), 'should preserve p');
    assert.ok(kinds.includes('blockquote'), 'should preserve blockquote');
    assert.ok(kinds.includes('li'), 'should preserve li');
    assert.ok(kinds.includes('figcaption'), 'should preserve figcaption');

    // No duplicate emission for <li><p>Preserve semantic headings...</p></li>
    const nestedMatches = result.blocks.filter((b) =>
      b.text.includes('Preserve semantic headings and paragraphs'),
    );
    assert.equal(nestedMatches.length, 1);
    assert.equal(nestedMatches[0].kind, 'li');
    assert.equal(nestedMatches[0].listIndex, 1);

    const listBlocks = result.blocks.filter((b) => b.kind === 'li');
    assert.equal(listBlocks.length, 3);
    assert.equal(listBlocks[0].listIndex, 1);
    assert.equal(listBlocks[1].listIndex, 2);
    assert.equal(listBlocks[2].listIndex, 3);
    assert.equal(listBlocks[2].isListEnd, true);

    const fullSpoken = result.blocks.map((b) => b.text).join('\n');
    // Preserved safe inline terms & editorial brackets
    assert.ok(fullSpoken.includes('HTTP'));
    assert.ok(fullSpoken.includes('true'));
    assert.ok(fullSpoken.includes('[emphasis added]'));
    assert.ok(fullSpoken.includes('(Section 3)'));

    // Stripped noise & boilerplate
    assert.equal(fullSpoken.includes('Accept all cookies'), false);
    assert.equal(fullSpoken.includes('Related Articles'), false);
    assert.equal(fullSpoken.includes('Copyright 2026'), false);
    assert.equal(fullSpoken.includes('ignoredCodeBlock'), false);
    assert.equal(fullSpoken.includes('npm run ignored-snippet'), false);
    assert.equal(fullSpoken.includes('https://example.com'), false);
    assert.equal(fullSpoken.includes('www.example.org'), false);
    assert.equal(fullSpoken.includes('[1]'), false);
    assert.equal(fullSpoken.includes('[2, 3]'), false);
    assert.equal(fullSpoken.includes('[12–15]'), false);
    assert.equal(fullSpoken.includes('[citation needed]'), false);
    assert.equal(fullSpoken.includes('[edit]'), false);
    assert.equal(fullSpoken.includes('[note 2]'), false);
    assert.equal(fullSpoken.includes('[ref]'), false);
    assert.equal(fullSpoken.includes('super_long_internal_build_hash'), false);
    assert.equal(fullSpoken.includes('clamp(speed'), false);
    assert.equal(fullSpoken.includes('Share this article'), false);
    assert.equal(fullSpoken.includes('SVG diagram noise'), false);

    // Live doc must remain unmutated
    assert.notEqual(doc.querySelector('nav'), null);
    assert.notEqual(doc.querySelector('pre'), null);
  });

  it('falls back cleanly when Readability returns null (short pages and leaf divs)', () => {
    const shortSemanticDom = new JSDOM(
      `<!doctype html><html lang="fr"><head><title>Court</title></head>
      <body><nav>Menu</nav><main><h1>Titre</h1><p>Premier paragraphe court.</p><p>Deuxième paragraphe.</p></main></body></html>`,
      { url: 'https://example.fr/short' },
    );
    const shortRes = extractWebArticle(
      shortSemanticDom.window.document,
      'https://example.fr/short',
    );
    assert.equal(shortRes.htmlLang, 'fr');
    assert.equal(shortRes.blocks.length, 3);
    assert.equal(shortRes.blocks[0].kind, 'h1');
    assert.equal(shortRes.blocks[0].text, 'Titre');

    const divOnlyDom = new JSDOM(
      `<!doctype html><html><body><div id="content"><div>First plain div block.</div><div>Second plain div block.</div></div></body></html>`,
      { url: 'https://example.com/divs' },
    );
    const divRes = extractWebArticle(
      divOnlyDom.window.document,
      'https://example.com/divs',
    );
    assert.equal(divRes.blocks.length, 2);
    assert.deepEqual(
      divRes.blocks.map((b) => b.kind),
      ['p', 'p'],
    );
  });

  it('strips DevSite custom widgets, recovers .devsite-article-body when Readability drops it, and prefers sourceH1Text', () => {
    const devsiteDom = new JSDOM(
      `<!doctype html><html lang="en">
      <head><title>Looker Studio quickstart | Looker Studio | Google Cloud Documentation</title></head>
      <body>
        <article class="devsite-article">
          <h1 class="devsite-page-title">
            Looker Studio quickstart
            <span data-nosnippet="">
              <devsite-actions>
                <devsite-feature-tooltip>
                  <span slot="popout-heading">Stay organized with collections</span>
                  <span>Save and categorize content based on your preferences.</span>
                </devsite-feature-tooltip>
                <devsite-bookmark></devsite-bookmark>
                <devsite-llm-tools></devsite-llm-tools>
              </devsite-actions>
            </span>
          </h1>
          <div class="devsite-article-body">
            <p>In this tutorial, you will learn how to create your first report and connect data.</p>
            <ul>
              <li>Create a new report from the home screen.</li>
              <li>Add a sample data source to the report.</li>
              <li>Create a bar chart and style the layout.</li>
              <li>View and share your finished report with teammates.</li>
            </ul>
          </div>
          <devsite-feedback></devsite-feedback>
          <devsite-thumb-rating></devsite-thumb-rating>
          <div class="devsite-content-footer">
            <p>Except as otherwise noted, the content of this page is licensed under Creative Commons.</p>
            <p>Last updated 2026-04-14 UTC.</p>
          </div>
        </article>
      </body></html>`,
      { url: 'https://docs.cloud.google.com/data-studio/tutorial-report-intro?hl=en' },
    );
    const res = extractWebArticle(
      devsiteDom.window.document,
      'https://docs.cloud.google.com/data-studio/tutorial-report-intro?hl=en',
    );
    assert.equal(res.blocks[0].kind, 'h1');
    assert.equal(res.blocks[0].text, 'Looker Studio quickstart');
    const fullText = res.blocks.map((b) => b.text).join('\n');
    assert.ok(fullText.includes('In this tutorial, you will learn how to create your first report'));
    assert.ok(fullText.includes('Create a new report from the home screen.'));
    assert.equal(fullText.includes('Stay organized with collections'), false);
    assert.equal(fullText.includes('Save and categorize content'), false);
  });

  it('extracts Articulate Rise 360 nested heading/paragraph DOM and open Shadow DOM without dropping headings', () => {
    const riseDom = new JSDOM(
      `<!doctype html><html lang="en">
      <head><title>Gemini Platform Lesson</title></head>
      <body>
        <main>
          <div class="block-text__container">
            <div class="block-text__wrapper">
              <div class="block-text__heading">
                <h2>
                  <div class="brand--linkColor">
                    <div class="fr-view rise-tiptap">
                      <div><p><strong>Overview</strong></p></div>
                    </div>
                  </div>
                </h2>
              </div>
              <div class="block-text__text">
                <p>This lesson introduces how enterprise teams design reliable AI workflows across departments and services.</p>
              </div>
            </div>
          </div>
          <div class="block-text__container">
            <div class="block-text__wrapper">
              <div class="block-text__heading">
                <h2>
                  <div class="brand--linkColor">
                    <div class="fr-view rise-tiptap">
                      <div><p><strong>Key takeaway</strong></p></div>
                    </div>
                  </div>
                </h2>
              </div>
              <div class="block-text__text">
                <p>By building agents with Gemini platform, you automate repetitive tasks and keep human reviewers in control of key outcomes.</p>
              </div>
            </div>
          </div>
          <div class="block-text__container">
            <div class="block-text__heading"><p>Next steps</p></div>
            <div class="block-text__text"><p>Review the deployment checklist before launching to production users.</p></div>
          </div>
        </main>
      </body></html>`,
      { url: 'https://rise.articulate.com/share/lesson-1' },
    );

    const riseRes = extractWebArticle(
      riseDom.window.document,
      'https://rise.articulate.com/share/lesson-1',
    );
    const overviewHeadings = riseRes.blocks.filter((b) => b.text === 'Overview');
    const takeawayHeadings = riseRes.blocks.filter((b) => b.text === 'Key takeaway');
    const nextStepsHeadings = riseRes.blocks.filter((b) => b.text === 'Next steps');
    assert.equal(overviewHeadings.length, 1);
    assert.equal(overviewHeadings[0].kind, 'h2');
    assert.equal(takeawayHeadings.length, 1);
    assert.equal(takeawayHeadings[0].kind, 'h2');
    assert.equal(nextStepsHeadings.length, 1);
    assert.equal(nextStepsHeadings[0].kind, 'h2');
    assert.ok(
      riseRes.blocks.some((b) =>
        b.kind === 'p' && b.text.includes('By building agents with Gemini platform'),
      ),
    );

    // Open Shadow DOM article extraction (with <slot>, <style>/<script> skipping, and boilerplate host)
    const shadowDom = new JSDOM(
      `<!doctype html><html lang="en">
      <head><title>Shadow Article</title></head>
      <body>
        <nav-shell></nav-shell>
        <article-shell>
          <span slot="heading">Shadow Slotted Title</span>
          <p>Slotted light body paragraph explains the architecture clearly.</p>
        </article-shell>
      </body></html>`,
      { url: 'https://example.com/shadow-article' },
    );
    const shadowDoc = shadowDom.window.document;
    const navShell = shadowDoc.querySelector('nav-shell')!;
    navShell.attachShadow({ mode: 'open' }).innerHTML = '<nav>Shadow Nav Noise</nav>';
    const articleShell = shadowDoc.querySelector('article-shell')!;
    const sr = articleShell.attachShadow({ mode: 'open' });
    sr.innerHTML = `
      <style>.hidden { color: red; }</style>
      <script>window.__noise = 1;</script>
      <template><p>Template noise</p></template>
      <article>
        <div role="heading" aria-level="1"><slot name="heading"></slot></div>
        <div class="ql-headline-2">Shadow Section Heading</div>
        <p>First shadow root paragraph provides enough prose for extraction.</p>
        <slot></slot>
      </article>
    `;

    const shadowRes = extractWebArticle(shadowDoc, 'https://example.com/shadow-article');
    const shadowTexts = shadowRes.blocks.map((b) => `${b.kind}:${b.text}`);
    assert.ok(shadowTexts.includes('h1:Shadow Slotted Title'), `Got: ${JSON.stringify(shadowTexts)}`);
    assert.ok(shadowTexts.includes('h2:Shadow Section Heading'));
    assert.ok(shadowTexts.some((t) => t.startsWith('p:First shadow root paragraph')));
    assert.ok(shadowTexts.some((t) => t.startsWith('p:Slotted light body paragraph')));
    assert.equal(shadowTexts.some((t) => t.includes('Shadow Nav Noise')), false);
    assert.equal(shadowTexts.some((t) => t.includes('Template noise')), false);
    // Live doc must remain unmutated
    assert.ok(sr.querySelector('style') !== null);
  });
});

describe('Selection Extraction & PDF Precedence (selection-extractor.ts & extract-injected.ts)', () => {
  it('extracts semantic blocks from DOM Range selection and strips spoken noise', () => {
    const html = readFixture('selection.html');
    const dom = new JSDOM(html, { url: 'https://example.com/sel' });
    const doc = dom.window.document;
    const sel = dom.window.getSelection()!;

    const range = doc.createRange();
    range.setStartBefore(doc.getElementById('sel-heading')!);
    range.setEndAfter(doc.getElementById('sel-li-2')!);
    sel.removeAllRanges();
    sel.addRange(range);

    const extracted = extractSelection(doc, 'https://example.com/sel');
    assert.equal(extracted.htmlLang, 'en');
    assert.deepEqual(
      extracted.blocks.map((b) => b.kind),
      ['h2', 'p', 'blockquote', 'li', 'li'],
    );

    const combined = extracted.blocks.map((b) => b.text).join(' ');
    assert.ok(combined.includes('Highlighted Section Heading'));
    assert.ok(combined.includes('emphasized words'));
    assert.ok(combined.includes('HTTP'));
    assert.equal(combined.includes('compute(a, b)'), false);
    assert.equal(combined.includes('[1]'), false);
    assert.equal(combined.includes('[2]'), false);
    assert.equal(combined.includes('https://example.com'), false);
    assert.equal(combined.includes('Unselected introductory'), false);
    assert.equal(combined.includes('Trailing unselected'), false);
  });

  it('extracts plain inline fragment and fallbackSelectionText into paragraph blocks', () => {
    const html = readFixture('selection.html');
    const dom = new JSDOM(html, { url: 'https://example.com/sel' });
    const doc = dom.window.document;
    const sel = dom.window.getSelection()!;

    // Inline selection strictly inside #before text node
    const textNode = doc.getElementById('before')!.firstChild!;
    const inlineRange = doc.createRange();
    inlineRange.setStart(textNode, 0);
    inlineRange.setEnd(textNode, 23);
    sel.removeAllRanges();
    sel.addRange(inlineRange);

    const inlineRes = extractSelection(doc, 'https://example.com/sel');
    assert.equal(inlineRes.blocks.length, 1);
    assert.equal(inlineRes.blocks[0].kind, 'p');
    assert.equal(inlineRes.blocks[0].text, 'Unselected introductory');

    // Empty DOM selection falls back to context-menu fallbackSelectionText
    sel.removeAllRanges();
    const fallbackRes = extractSelection(
      doc,
      'https://example.com/sel',
      'First fallback paragraph [1].\n\nSecond fallback paragraph at https://example.com.',
    );
    assert.equal(fallbackRes.blocks.length, 2);
    assert.deepEqual(fallbackRes.blocks, [
      { kind: 'p', text: 'First fallback paragraph.' },
      { kind: 'p', text: 'Second fallback paragraph at.' },
    ]);
  });

  it('prioritizes mode === "selection" over PDF detection in extract-injected', async () => {
    const pdfDom = new JSDOM(
      `<!doctype html><html><head><title>Paper.pdf</title></head><body><embed type="application/x-google-chrome-pdf" src="https://example.com/paper.pdf"></body></html>`,
      { url: 'https://example.com/paper.pdf' },
    );

    let fetchCalled = false;
    const fakePdfBytes = new TextEncoder().encode('%PDF-1.4 fake bytes');
    const mockFetch: typeof fetch = async () => {
      fetchCalled = true;
      return new Response(fakePdfBytes, {
        status: 200,
        headers: { 'content-length': String(fakePdfBytes.byteLength) },
      });
    };

    // Selection on PDF tab MUST run selection first without fetching PDF
    const selPayload = await runPageExtraction({
      mode: 'selection',
      selectionText: 'Selected passage from PDF viewer.\n\nSecond selected sentence.',
      doc: pdfDom.window.document,
      url: 'https://example.com/paper.pdf',
      fetchImpl: mockFetch,
    });

    assert.equal(fetchCalled, false);
    assert.equal(selPayload.kind, 'blocks');
    if (selPayload.kind === 'blocks') {
      assert.equal(selPayload.sourceType, 'selection');
      assert.equal(selPayload.blocks.length, 2);
      assert.equal(selPayload.blocks[0].text, 'Selected passage from PDF viewer.');
    }

    // Auto mode on PDF tab fetches PDF bytes and returns pdf_bytes
    const pdfPayload = await runPageExtraction({
      mode: 'auto',
      doc: pdfDom.window.document,
      url: 'https://example.com/paper.pdf',
      fetchImpl: mockFetch,
    });
    assert.equal(fetchCalled, true);
    assert.equal(pdfPayload.kind, 'pdf_bytes');
    if (pdfPayload.kind === 'pdf_bytes') {
      assert.equal(pdfPayload.sourceType, 'pdf');
      assert.equal(pdfPayload.byteLength, fakePdfBytes.byteLength);
      assert.equal(
        Buffer.from(pdfPayload.base64, 'base64').toString('utf8'),
        '%PDF-1.4 fake bytes',
      );
    }
  });

  it('extracts <textarea> and selectable <input> selections while ignoring <input type="password">', async () => {
    const dom = new JSDOM(
      `<!doctype html><html><body>
        <article><p>Fallback article body paragraph.</p></article>
        <textarea id="ta">First selected paragraph.\n\nSecond selected paragraph.</textarea>
        <input id="txt" type="text" value="Hello selectable input value" />
        <input id="pwd" type="password" value="super-secret-password" />
      </body></html>`,
      { url: 'https://example.com/forms' },
    );
    const doc = dom.window.document;

    // 1. <textarea> selection works even without focus (and triggers auto selection mode)
    const ta = doc.getElementById('ta') as HTMLTextAreaElement;
    ta.selectionStart = 0;
    ta.selectionEnd = ta.value.length;

    assert.equal(hasReadableSelection(doc), true);
    assert.equal(hasLiveLightDomSelectionRange(doc), false);

    const taRes = extractSelection(doc, 'https://example.com/forms');
    assert.deepEqual(taRes.blocks, [
      { kind: 'p', text: 'First selected paragraph.' },
      { kind: 'p', text: 'Second selected paragraph.' },
    ]);

    const autoTaPayload = await runPageExtraction({
      mode: 'auto',
      doc,
      url: 'https://example.com/forms',
    });
    assert.equal(autoTaPayload.kind, 'blocks');
    if (autoTaPayload.kind === 'blocks') {
      assert.equal(autoTaPayload.sourceType, 'selection');
      assert.equal(autoTaPayload.blocks.length, 2);
    }

    // Clear textarea selection; test <input type="text"> selection
    ta.selectionStart = 0;
    ta.selectionEnd = 0;
    const txt = doc.getElementById('txt') as HTMLInputElement;
    txt.focus();
    txt.selectionStart = 6;
    txt.selectionEnd = 22;

    assert.equal(hasReadableSelection(doc), true);
    const txtRes = extractSelection(doc, 'https://example.com/forms');
    assert.deepEqual(txtRes.blocks, [{ kind: 'p', text: 'selectable input' }]);

    // Clear text input selection; verify <input type="password"> is strictly ignored
    txt.selectionStart = 0;
    txt.selectionEnd = 0;
    const pwd = doc.getElementById('pwd') as HTMLInputElement;
    pwd.focus();
    pwd.selectionStart = 0;
    pwd.selectionEnd = pwd.value.length;

    assert.equal(hasReadableSelection(doc), false);
    const pwdRes = extractSelection(doc, 'https://example.com/forms');
    assert.equal(pwdRes.blocks.length, 0);
  });

  it('extracts partial <textarea> selection when getComposedRanges wraps the <textarea> element', () => {
    const dom = new JSDOM(
      `<!doctype html><html><body><main><p>Intro</p><textarea id="ta">Prefix ignored. Selected textarea text for read aloud. Suffix ignored.</textarea><div id="shadow-host"></div></main></body></html>`,
      { url: 'https://example.com/ta-composed' },
    );
    const doc = dom.window.document;
    const main = doc.querySelector('main')!;
    const ta = doc.getElementById('ta') as HTMLTextAreaElement;
    const host = doc.getElementById('shadow-host')!;
    host.attachShadow({ mode: 'open' }).innerHTML = '<p>Shadow</p>';

    const target = 'Selected textarea text for read aloud.';
    const start = ta.value.indexOf(target);
    ta.focus();
    ta.setSelectionRange(start, start + target.length);

    const taIndex = Array.from(main.childNodes).indexOf(ta);
    const wrappedRange = {
      startContainer: main,
      startOffset: taIndex,
      endContainer: main,
      endOffset: taIndex + 1,
      collapsed: false,
    };

    Object.defineProperty(dom.window, 'getSelection', {
      configurable: true,
      value: () => ({
        rangeCount: 1,
        isCollapsed: true,
        getRangeAt: () => ({
          startContainer: main,
          startOffset: taIndex,
          endContainer: main,
          endOffset: taIndex,
          collapsed: true,
          toString: () => '',
        }),
        getComposedRanges: () => [wrappedRange],
        toString: () => target,
      }),
    });

    assert.equal(hasLiveLightDomSelectionRange(doc), false);
    assert.equal(hasReadableSelection(doc), true);

    const res = extractSelection(doc, 'https://example.com/ta-composed');
    assert.deepEqual(res.blocks, [{ kind: 'p', text: target }]);
  });

  it('extracts open Shadow DOM selections via shadowRoot.getSelection and getComposedRanges', async () => {
    // 1. shadowRoot.getSelection() path
    const domShadowSel = new JSDOM(
      `<!doctype html><html><body><div id="host"></div><p>Light DOM paragraph.</p></body></html>`,
      { url: 'https://example.com/shadow-sel' },
    );
    const doc1 = domShadowSel.window.document;
    const host1 = doc1.getElementById('host')!;
    const sr1 = host1.attachShadow({ mode: 'open' });
    sr1.innerHTML = '<h2>Shadow Heading</h2><p>Shadow paragraph [1] with text.</p>';

    const shadowRange = doc1.createRange();
    shadowRange.setStartBefore(sr1.querySelector('h2')!);
    shadowRange.setEndAfter(sr1.querySelector('p')!);

    Object.defineProperty(sr1, 'getSelection', {
      configurable: true,
      value: () => ({
        rangeCount: 1,
        isCollapsed: false,
        getRangeAt: () => shadowRange,
        toString: () => 'Shadow Heading Shadow paragraph [1] with text.',
      }),
    });

    assert.equal(hasReadableSelection(doc1), true);
    assert.equal(hasLiveLightDomSelectionRange(doc1), false);

    const srRes = extractSelection(doc1, 'https://example.com/shadow-sel');
    assert.deepEqual(srRes.blocks, [
      { kind: 'h2', text: 'Shadow Heading', headingLevel: 2 },
      { kind: 'p', text: 'Shadow paragraph with text.' },
    ]);

    const autoShadowPayload = await runPageExtraction({
      mode: 'auto',
      doc: doc1,
      url: 'https://example.com/shadow-sel',
    });
    assert.equal(autoShadowPayload.kind, 'blocks');
    if (autoShadowPayload.kind === 'blocks') {
      assert.equal(autoShadowPayload.sourceType, 'selection');
      assert.equal(autoShadowPayload.blocks.length, 2);
    }

    // 2. selection.getComposedRanges({ shadowRoots }) path (StaticRange inside nested open ShadowRoot)
    const domComposed = new JSDOM(
      `<!doctype html><html><body><div id="outer"></div></body></html>`,
      { url: 'https://example.com/composed' },
    );
    const doc2 = domComposed.window.document;
    const outer = doc2.getElementById('outer')!;
    const outerSr = outer.attachShadow({ mode: 'open' });
    outerSr.innerHTML = '<div id="inner"></div>';
    const inner = outerSr.getElementById('inner')!;
    const innerSr = inner.attachShadow({ mode: 'open' });
    innerSr.innerHTML = '<p id="sp">Nested composed selection text.</p>';

    const spText = innerSr.getElementById('sp')!.firstChild!;
    let receivedShadowRootsCount = 0;
    const topSel = domComposed.window.getSelection()!;
    Object.defineProperty(topSel, 'getComposedRanges', {
      configurable: true,
      value: (opts?: { shadowRoots?: ShadowRoot[] }) => {
        receivedShadowRootsCount = opts?.shadowRoots?.length ?? 0;
        return [
          {
            startContainer: spText,
            startOffset: 7,
            endContainer: spText,
            endOffset: 30,
            collapsed: false,
          },
        ];
      },
    });

    assert.equal(hasReadableSelection(doc2), true);
    assert.equal(hasLiveLightDomSelectionRange(doc2), false);

    const composedRes = extractSelection(doc2, 'https://example.com/composed');
    assert.equal(receivedShadowRootsCount, 2);
    assert.deepEqual(composedRes.blocks, [
      { kind: 'p', text: 'composed selection text' },
    ]);
  });

  it('extracts selection.toString() fallback when rangeCount === 0 and handles PDF empty selection & highlighter throw', async () => {
    // 1. selection.toString() fallback when rangeCount === 0
    const dom = new JSDOM(
      `<!doctype html><html><body><p>Body text</p></body></html>`,
      { url: 'https://example.com/str-fallback' },
    );
    const doc = dom.window.document;
    const sel = dom.window.getSelection()!;
    sel.removeAllRanges();
    Object.defineProperty(sel, 'toString', {
      configurable: true,
      value: () => 'Direct selection string\n\nSecond line [2].',
    });

    assert.equal(hasReadableSelection(doc), true);
    assert.equal(hasLiveLightDomSelectionRange(doc), false);

    const strRes = extractSelection(
      doc,
      'https://example.com/str-fallback',
      'Context menu fallback should not override selection.toString()',
    );
    assert.deepEqual(strRes.blocks, [
      { kind: 'p', text: 'Direct selection string' },
      { kind: 'p', text: 'Second line.' },
    ]);

    // 2. PDF tab with mode === 'selection' and NO selectionText returns PDF-specific EMPTY_CONTENT guidance
    const pdfDom = new JSDOM(
      `<!doctype html><html><head><title>Paper.pdf</title></head><body><embed type="application/x-google-chrome-pdf" src="https://example.com/paper.pdf"></body></html>`,
      { url: 'https://example.com/paper.pdf' },
    );
    const pdfEmptySel = await runPageExtraction({
      mode: 'selection',
      doc: pdfDom.window.document,
      url: 'https://example.com/paper.pdf',
    });
    assert.equal(pdfEmptySel.kind, 'error');
    if (pdfEmptySel.kind === 'error') {
      assert.equal(pdfEmptySel.errorCode, 'EMPTY_CONTENT');
      assert.equal(
        pdfEmptySel.message,
        'Chrome\'s built-in PDF viewer isolates highlighted text from the Side Panel Selection button. Right-click your highlighted text and choose "Read selected text aloud", or click "Read Page" to read the full PDF.',
      );
    }

    // 3. prepareSelectionSession throwing must NOT fail runPageExtraction
    const hlDom = new JSDOM(
      `<!doctype html><html><body><p id="p1">Readable highlighted paragraph.</p></body></html>`,
      { url: 'https://example.com/hl-throw' },
    );
    const hlDoc = hlDom.window.document;
    const hlSel = hlDom.window.getSelection()!;
    const r = hlDoc.createRange();
    r.selectNodeContents(hlDoc.getElementById('p1')!);
    hlSel.removeAllRanges();
    hlSel.addRange(r);

    const g = globalThis as Record<string, unknown>;
    const prevDoc = g.document;
    const prevHl = g.__chromeReaderHighlighter;
    let clearCalled = false;
    try {
      g.document = hlDoc;
      g.__chromeReaderHighlighter = {
        prepareArticleSession() {},
        prepareSelectionSession() {
          throw new Error('Simulated highlighter range error');
        },
        highlightChunk() {},
        clear() {
          clearCalled = true;
        },
        getSessionMode: () => 'idle',
        getMatchedElementsCount: () => 0,
      };

      const res = await runPageExtraction({
        mode: 'selection',
        doc: hlDoc,
        url: 'https://example.com/hl-throw',
      });
      assert.equal(clearCalled, true);
      assert.equal(res.kind, 'blocks');
      if (res.kind === 'blocks') {
        assert.equal(res.sourceType, 'selection');
        assert.deepEqual(res.blocks, [
          { kind: 'p', text: 'Readable highlighted paragraph.' },
        ]);
      }
    } finally {
      g.document = prevDoc;
      g.__chromeReaderHighlighter = prevHl;
    }
  });

  it('preserves single-newline separate blocks/list items in plain selection fallback while merging mid-sentence wraps', () => {
    const dom = new JSDOM('<!doctype html><html><body><p>Body</p></body></html>', {
      url: 'https://example.com/plain-nl',
    });
    const res = extractSelection(
      dom.window.document,
      'https://example.com/plain-nl',
      [
        'Looker Studio quickstart',
        'In this tutorial, you learn how to:',
        '- Create a new report',
        '- Add a data source',
        'This long sentence wraps',
        'across two lines cleanly.',
      ].join('\n'),
    );
    assert.deepEqual(res.blocks, [
      { kind: 'p', text: 'Looker Studio quickstart' },
      { kind: 'p', text: 'In this tutorial, you learn how to:' },
      { kind: 'li', text: 'Create a new report', listIndex: 1 },
      { kind: 'li', text: 'Add a data source', listIndex: 2, isListEnd: true },
      { kind: 'p', text: 'This long sentence wraps across two lines cleanly.' },
    ]);
  });

  it('extracts Articulate Rise 360 DOM selections (across-blocks and title-only) and ARIA/class headings', () => {
    const dom = new JSDOM(
      `<!doctype html><html><body>
        <main>
          <div id="sec-1" class="block-text__container">
            <div class="block-text__heading">
              <h2>
                <div class="brand--linkColor">
                  <div class="fr-view rise-tiptap">
                    <div><p><strong id="rise-title-strong">Overview</strong></p></div>
                  </div>
                </div>
              </h2>
            </div>
            <div class="block-text__text">
              <p id="rise-body-1">First overview sentence.</p>
            </div>
          </div>
          <div id="sec-2" class="block-text__container">
            <div class="block-text__heading">
              <h2>
                <div class="brand--linkColor">
                  <div class="fr-view rise-tiptap">
                    <div><p><strong id="rise-takeaway-strong">Key takeaway</strong></p></div>
                  </div>
                </div>
              </h2>
            </div>
            <div class="block-text__text">
              <p id="rise-body-2">By building agents with Gemini platform, teams move faster.</p>
            </div>
          </div>
          <div id="aria-h" role="heading" aria-level="3">ARIA Selection Heading</div>
          <div id="cls-h" class="block-text__heading">Class Heading Only</div>
        </main>
      </body></html>`,
      { url: 'https://rise.articulate.com/share/sel' },
    );
    const doc = dom.window.document;
    const sel = dom.window.getSelection()!;

    // 1. Across-blocks selection from "Overview" through "Key takeaway" body
    const acrossRange = doc.createRange();
    acrossRange.setStart(doc.getElementById('rise-title-strong')!.firstChild!, 0);
    acrossRange.setEndAfter(doc.getElementById('rise-body-2')!);
    sel.removeAllRanges();
    sel.addRange(acrossRange);

    const acrossRes = extractSelection(doc, 'https://rise.articulate.com/share/sel');
    assert.deepEqual(acrossRes.blocks, [
      { kind: 'h2', headingLevel: 2, text: 'Overview' },
      { kind: 'p', text: 'First overview sentence.' },
      { kind: 'h2', headingLevel: 2, text: 'Key takeaway' },
      { kind: 'p', text: 'By building agents with Gemini platform, teams move faster.' },
    ]);

    // 2. Title-only selection strictly inside <h2>...<p><strong>Key takeaway</strong></p>...</h2>
    const titleOnlyRange = doc.createRange();
    const takeawayText = doc.getElementById('rise-takeaway-strong')!.firstChild!;
    titleOnlyRange.setStart(takeawayText, 0);
    titleOnlyRange.setEnd(takeawayText, takeawayText.textContent!.length);
    sel.removeAllRanges();
    sel.addRange(titleOnlyRange);

    const titleOnlyRes = extractSelection(doc, 'https://rise.articulate.com/share/sel');
    assert.deepEqual(titleOnlyRes.blocks, [
      { kind: 'h2', headingLevel: 2, text: 'Key takeaway' },
    ]);

    // 3. ARIA role="heading" and class-based heading selection
    const ariaRange = doc.createRange();
    ariaRange.setStartBefore(doc.getElementById('aria-h')!);
    ariaRange.setEndAfter(doc.getElementById('cls-h')!);
    sel.removeAllRanges();
    sel.addRange(ariaRange);

    const ariaRes = extractSelection(doc, 'https://rise.articulate.com/share/sel');
    assert.deepEqual(ariaRes.blocks, [
      { kind: 'h3', headingLevel: 3, text: 'ARIA Selection Heading' },
      { kind: 'h2', headingLevel: 2, text: 'Class Heading Only' },
    ]);
  });

  it('scales beyond 200 ShadowRoots, preserves cross-root Light+Shadow headings, and extracts <slot> composed trees', () => {
    // 1. >200 ShadowRoots scalability (e.g. 250 Web Components)
    const manyDom = new JSDOM(
      `<!doctype html><html><body><main id="many-root"></main></body></html>`,
      { url: 'https://skills.google/paths/1/documents/1' },
    );
    const manyDoc = manyDom.window.document;
    const manyMain = manyDoc.getElementById('many-root')!;
    let targetShadow: ShadowRoot | null = null;
    for (let i = 0; i < 250; i += 1) {
      const el = manyDoc.createElement('div');
      const sr = el.attachShadow({ mode: 'open' });
      if (i === 249) {
        sr.innerHTML = '<h2 id="deep-h2">Deep Shadow Heading</h2><p id="deep-p">Shadow body past 200 roots.</p>';
        targetShadow = sr;
      } else {
        sr.innerHTML = '<span>Chrome nav widget</span>';
      }
      manyMain.appendChild(el);
    }
    assert.ok(targetShadow);
    const deepH2Text = targetShadow.getElementById('deep-h2')!.firstChild!;
    const deepPText = targetShadow.getElementById('deep-p')!.firstChild!;
    let collectedShadowCount = 0;
    const manySel = manyDom.window.getSelection()!;
    Object.defineProperty(manySel, 'getComposedRanges', {
      configurable: true,
      value: (opts?: { shadowRoots?: ShadowRoot[] }) => {
        collectedShadowCount = opts?.shadowRoots?.length ?? 0;
        return [
          {
            startContainer: deepH2Text,
            startOffset: 0,
            endContainer: deepPText,
            endOffset: deepPText.textContent!.length,
            collapsed: false,
          },
        ];
      },
    });

    assert.equal(hasReadableSelection(manyDoc), true);
    const manyRes = extractSelection(manyDoc, 'https://skills.google/paths/1/documents/1');
    assert.equal(collectedShadowCount, 250);
    assert.deepEqual(manyRes.blocks, [
      { kind: 'h2', headingLevel: 2, text: 'Deep Shadow Heading' },
      { kind: 'p', text: 'Shadow body past 200 roots.' },
    ]);

    // 2. Cross-root Light+Shadow structured selection (h1 + Shadow h2/p + trailing Light p)
    const crossDom = new JSDOM(
      `<!doctype html><html><body><main>
        <h1 id="light-h1">Introduction to AI Agents</h1>
        <wc-lesson id="lesson-wc"></wc-lesson>
        <p id="light-tail">Trailing light paragraph.</p>
      </main></body></html>`,
      { url: 'https://skills.google/paths/1/documents/2' },
    );
    const crossDoc = crossDom.window.document;
    const lessonSr = crossDoc.getElementById('lesson-wc')!.attachShadow({ mode: 'open' });
    lessonSr.innerHTML = '<h2>Key takeaway</h2><p>Agents use tools to act in environments.</p>';
    const startLight = crossDoc.getElementById('light-h1')!.firstChild!;
    const endLight = crossDoc.getElementById('light-tail')!.firstChild!;
    const crossSel = crossDom.window.getSelection()!;
    Object.defineProperty(crossSel, 'getComposedRanges', {
      configurable: true,
      value: () => [
        {
          startContainer: startLight,
          startOffset: 0,
          endContainer: endLight,
          endOffset: endLight.textContent!.length,
          collapsed: false,
        },
      ],
    });

    const crossRes = extractSelection(crossDoc, 'https://skills.google/paths/1/documents/2');
    assert.deepEqual(crossRes.blocks, [
      { kind: 'h1', headingLevel: 1, text: 'Introduction to AI Agents' },
      { kind: 'h2', headingLevel: 2, text: 'Key takeaway' },
      { kind: 'p', text: 'Agents use tools to act in environments.' },
      { kind: 'p', text: 'Trailing light paragraph.' },
    ]);

    const highlightRanges = resolveHighlightableSelectionRanges(crossDoc);
    assert.ok(highlightRanges.length >= 2);
    assert.ok(highlightRanges.every((r) => !r.collapsed));

    // 3. <slot> composed-tree extraction inside a ShadowRoot (startRoot === endRoot !== doc)
    const slotDom = new JSDOM(
      `<!doctype html><html><body><wc-card id="card-host"><h2 slot="title">Slotted Heading</h2><p>Slotted light body.</p></wc-card></body></html>`,
      { url: 'https://example.com/slot-sel' },
    );
    const slotDoc = slotDom.window.document;
    const cardSr = slotDoc.getElementById('card-host')!.attachShadow({ mode: 'open' });
    cardSr.innerHTML =
      '<div id="card-wrap"><slot name="title"></slot><p id="shadow-mid">Shadow middle sentence.</p><slot></slot></div>';
    const wrapEl = cardSr.getElementById('card-wrap')!;
    const slotSel = slotDom.window.getSelection()!;
    Object.defineProperty(slotSel, 'getComposedRanges', {
      configurable: true,
      value: () => [
        {
          startContainer: wrapEl,
          startOffset: 0,
          endContainer: wrapEl,
          endOffset: wrapEl.childNodes.length,
          collapsed: false,
        },
      ],
    });

    const slotRes = extractSelection(slotDoc, 'https://example.com/slot-sel');
    assert.deepEqual(slotRes.blocks, [
      { kind: 'h2', headingLevel: 2, text: 'Slotted Heading' },
      { kind: 'p', text: 'Shadow middle sentence.' },
      { kind: 'p', text: 'Slotted light body.' },
    ]);
  });

  it('promotes sibling <div> bold headings, unsemantic <div> titles, newline titles, and inline flat titles without false positives, and guides on iframe EMPTY_CONTENT', async () => {
    // 1. Sibling <div> fragment wrappers: unsemantic <div> separator + bold-heading promotion
    const fragDom = new JSDOM(
      `<!doctype html><html><body><main id="frag-main">
        <div id="w1"><p><strong>Bold Wrapper Heading</strong></p></div>
        <div id="w2"><p>Following prose sentence inside sibling wrapper.</p></div>
        <div id="w3">Plain div separator block</div>
        <p id="w4">Trailing semantic paragraph.</p>
      </main></body></html>`,
      { url: 'https://example.com/frag' },
    );
    const fragDoc = fragDom.window.document;
    const fragSel = fragDom.window.getSelection()!;
    const fragRange = fragDoc.createRange();
    fragRange.setStartBefore(fragDoc.getElementById('w1')!);
    fragRange.setEndAfter(fragDoc.getElementById('w4')!);
    fragSel.removeAllRanges();
    fragSel.addRange(fragRange);

    const fragRes = extractSelection(fragDoc, 'https://example.com/frag');
    assert.deepEqual(fragRes.blocks, [
      { kind: 'h3', headingLevel: 3, text: 'Bold Wrapper Heading' },
      { kind: 'p', text: 'Following prose sentence inside sibling wrapper.' },
      { kind: 'p', text: 'Plain div separator block' },
      { kind: 'p', text: 'Trailing semantic paragraph.' },
    ]);

    // 2. Unsemantic <div> container (no semantic tags) -> title div promoted to h2
    const divDom = new JSDOM(
      `<!doctype html><html><body><div id="unsem">
        <div id="u-title">Section Title</div>
        <div id="u-body">Agents use external tools to complete tasks reliably.</div>
      </div></body></html>`,
      { url: 'https://example.com/unsem' },
    );
    const divDoc = divDom.window.document;
    const divSel = divDom.window.getSelection()!;
    const divRange = divDoc.createRange();
    divRange.setStartBefore(divDoc.getElementById('u-title')!);
    divRange.setEndAfter(divDoc.getElementById('u-body')!);
    divSel.removeAllRanges();
    divSel.addRange(divRange);

    const divRes = extractSelection(divDoc, 'https://example.com/unsem');
    assert.deepEqual(divRes.blocks, [
      { kind: 'h2', headingLevel: 2, text: 'Section Title' },
      { kind: 'p', text: 'Agents use external tools to complete tasks reliably.' },
    ]);

    // 3. Newline plain-selection title -> h2 promotion (including short sentences)
    const plainDoc = new JSDOM('<!doctype html><html><body></body></html>').window.document;
    const shortNlRes = extractSelection(
      plainDoc,
      'https://example.com/plain',
      'Overview\nAgents use tools to act.',
    );
    assert.deepEqual(shortNlRes.blocks, [
      { kind: 'h2', headingLevel: 2, text: 'Overview' },
      { kind: 'p', text: 'Agents use tools to act.' },
    ]);

    // 4. Inline flat-text title split (collapsed Chrome selectionText) & false-split guards
    for (const [input, expected] of [
      [
        'Introduction to AI Agents An AI agent is a system that reasons and acts autonomously.',
        [
          { kind: 'h2', headingLevel: 2, text: 'Introduction to AI Agents' },
          { kind: 'p', text: 'An AI agent is a system that reasons and acts autonomously.' },
        ],
      ],
      [
        'AI Agents vs. traditional chatbots Traditional chatbots follow predefined rules and scripts.',
        [
          { kind: 'h2', headingLevel: 2, text: 'AI Agents vs. traditional chatbots' },
          { kind: 'p', text: 'Traditional chatbots follow predefined rules and scripts.' },
        ],
      ],
      [
        'Defining AI Agents Watch this video to understand how agents plan actions.',
        [
          { kind: 'h2', headingLevel: 2, text: 'Defining AI Agents' },
          { kind: 'p', text: 'Watch this video to understand how agents plan actions.' },
        ],
      ],
      [
        'Dr. Smith met Prof. J. R. R. Tolkien in Oxford.',
        [{ kind: 'p', text: 'Dr. Smith met Prof. J. R. R. Tolkien in Oxford.' }],
      ],
      [
        'Alice met Bob In Paris.',
        [{ kind: 'p', text: 'Alice met Bob In Paris.' }],
      ],
    ] as const) {
      const flatRes = extractSelection(plainDoc, 'https://skills.google/flat', input);
      assert.deepEqual(flatRes.blocks, expected, `Unexpected split for: ${input}`);
    }

    // 5. EMPTY_CONTENT iframe guidance when mode === 'selection' finds no selection on a page with <iframe>
    const iframePageDom = new JSDOM(
      `<!doctype html><html><body><main><iframe src="https://embed.example.com/lesson"></iframe></main></body></html>`,
      { url: 'https://skills.google/embed-host' },
    );
    const iframeEmptyPayload = await runPageExtraction({
      mode: 'selection',
      doc: iframePageDom.window.document,
      url: 'https://skills.google/embed-host',
    });
    assert.equal(iframeEmptyPayload.kind, 'error');
    if (iframeEmptyPayload.kind === 'error') {
      assert.equal(iframeEmptyPayload.errorCode, 'EMPTY_CONTENT');
      assert.match(iframeEmptyPayload.message, /embedded frame/i);
      assert.match(iframeEmptyPayload.message, /Read selected text aloud/);
    }
  });

  it('detects <iframe> inside <ql-iframe> open Shadow DOM via hasEmbeddedIframeInComposedTree and guides on empty selection', async () => {
    const noIframeDoc = new JSDOM(
      `<!doctype html><html><body><main><p>Plain page without frames.</p></main></body></html>`,
      { url: 'https://skills.google/plain' },
    ).window.document;
    assert.equal(hasEmbeddedIframeInComposedTree(noIframeDoc), false);

    const lightIframeDoc = new JSDOM(
      `<!doctype html><html><body><main><iframe src="https://example.com/frame"></iframe></main></body></html>`,
      { url: 'https://skills.google/light' },
    ).window.document;
    assert.equal(hasEmbeddedIframeInComposedTree(lightIframeDoc), true);

    // Zero light-DOM <iframe>s; <iframe> hosted strictly inside <ql-iframe> open ShadowRoot
    const qlDom = new JSDOM(
      `<!doctype html><html><body><main>
        <h1>Authentication and authorization for AI Agents</h1>
        <ql-iframe id="ql-frame"></ql-iframe>
      </main></body></html>`,
      { url: 'https://www.skills.google/paths/4525/course_templates/1504/documents/689350' },
    );
    const qlDoc = qlDom.window.document;
    assert.equal(qlDoc.querySelector('iframe'), null);
    const qlHost = qlDoc.getElementById('ql-frame')!;
    const qlShadow = qlHost.attachShadow({ mode: 'open' });
    qlShadow.innerHTML =
      '<div class="frame-wrap"><iframe src="https://storage.googleapis.com/cloud-training/lesson.html"></iframe></div>';

    assert.equal(hasEmbeddedIframeInComposedTree(qlDoc), true);

    const payload = await runPageExtraction({
      mode: 'selection',
      doc: qlDoc,
      url: 'https://www.skills.google/paths/4525/course_templates/1504/documents/689350',
    });
    assert.equal(payload.kind, 'error');
    if (payload.kind === 'error') {
      assert.equal(payload.errorCode, 'EMPTY_CONTENT');
      assert.equal(
        payload.message,
        'No readable text is currently selected in the main page. If your selection is inside an embedded frame, right-click the highlighted text and choose "Read selected text aloud".',
      );
    }
  });
});

describe('PDF Extraction (pdf-extractor.ts + pdfjs-dist)', () => {
  it('extracts multi-page 2-column PDF with accurate reading order, soft-hyphen rejoining, margin-only page suppression, and body number preservation', async () => {
    const pdfBytes = await generateSamplePdf();

    let capturedOpts: Record<string, unknown> | undefined;
    const wrappedGetDocument = (opts: {
      data: Uint8Array;
      disableFontFace?: boolean;
      isEvalSupported?: boolean;
      verbosity?: number;
    }) => {
      capturedOpts = opts;
      return pdfjs.getDocument(opts);
    };

    const payload = await extractPdfFromBytes(
      pdfBytes,
      'Architecture Report',
      'https://example.com/report.pdf',
      { getDocument: wrappedGetDocument },
    );

    assert.equal(capturedOpts?.disableFontFace, true);
    assert.equal(capturedOpts?.isEvalSupported, false);
    assert.equal(capturedOpts?.verbosity, 0);

    assert.equal(payload.kind, 'blocks');
    if (payload.kind !== 'blocks') return;

    assert.equal(payload.sourceType, 'pdf');
    assert.equal(payload.title, 'Architecture Report');

    const texts = payload.blocks.map((b) => b.text);
    const joined = texts.join('\n');

    // Verify headings & list items inferred cleanly
    assert.ok(payload.blocks.some((b) => b.kind === 'h1' && b.text.includes('Distributed Neural Reading Architecture Overview')));
    assert.ok(payload.blocks.some((b) => b.kind === 'h2' && b.text.includes('Performance Benchmarks')));
    const bullets = payload.blocks.filter((b) => b.kind === 'li' && b.pageNumber === 1);
    assert.equal(bullets.length, 2);
    assert.equal(bullets[0].listIndex, 1);
    assert.equal(bullets[1].listIndex, 2);
    assert.equal(bullets[1].isListEnd, true);

    // Verify per-band 2-column reading order:
    // Full-width heading -> Left column -> Right column -> Post-column full-width body
    const leftIdx = texts.findIndex((t) => t.includes('LEFT_COL_START'));
    const rightIdx = texts.findIndex((t) => t.includes('RIGHT_COL_START'));
    const postIdx = texts.findIndex((t) => t.includes('POST_COL_BODY'));
    assert.ok(leftIdx >= 0 && rightIdx > leftIdx && postIdx > rightIdx, `Order check failed: ${JSON.stringify(texts)}`);

    // Verify soft-hyphen rejoining: "architec-" + "ture" -> "architecture"
    assert.ok(joined.includes('architecture'), 'soft-hyphenated word should rejoin');
    assert.equal(joined.includes('architec-'), false);

    // Verify margin headers, footers, and margin page numbers are stripped
    assert.equal(joined.includes('Acme Neural Systems Report'), false);
    assert.equal(joined.includes('Confidential Draft'), false);
    assert.equal(joined.includes('Page 1 of 3'), false);
    assert.equal(joined.includes('Page 3 of 3'), false);
    assert.equal(texts.some((t) => t.trim() === '2'), false, 'standalone margin page number 2 should be stripped');

    // Verify body numbers remain intact!
    assert.ok(texts.some((t) => t.trim() === '42'), 'body standalone number 42 must NOT be stripped');
    assert.ok(texts.some((t) => t.trim() === '99'), 'body standalone number 99 must NOT be stripped');
    assert.ok(joined.includes('2026'), 'body year number must NOT be stripped');

    // Verify URL & citation stripping inside PDF prose
    assert.equal(joined.includes('https://example.org'), false);
    assert.equal(joined.includes('https://benchmark.example.com'), false);
    assert.equal(joined.includes('[1]'), false);
    assert.equal(joined.includes('[2, 3]'), false);
  });

  it('returns PDF_EMPTY for image-only or blank PDFs with zero text', async () => {
    const emptyBytes = await generateEmptyScannedPdf();
    const payload = await extractPdfFromBytes(
      emptyBytes,
      'Blank Scan',
      'https://example.com/scan.pdf',
      { getDocument: pdfjs.getDocument },
    );
    assert.equal(payload.kind, 'error');
    if (payload.kind === 'error') {
      assert.equal(payload.errorCode, 'PDF_EMPTY');
    }
  });

  it('handles negative page.view origins and 90°/270° rotated PDF text items cleanly', async () => {
    // 1. Negative origin page.view [-306, -396, 306, 396] with centered title above 2 columns
    const mockNegOriginPdf = {
      numPages: 1,
      async getPage() {
        return {
          view: [-306, -396, 306, 396],
          async getTextContent() {
            return {
              items: [
                { str: 'Centered Title', transform: [20, 0, 0, 20, -70, 320], width: 140, height: 20 },
                { str: 'LEFT_1', transform: [11, 0, 0, 11, -250, 250], width: 40, height: 11 },
                { str: 'First column line one.', transform: [11, 0, 0, 11, -204, 250], width: 100, height: 11 },
                { str: 'LEFT_2 First column line two.', transform: [11, 0, 0, 11, -250, 232], width: 140, height: 11 },
                { str: 'RIGHT_1 Second column line one.', transform: [11, 0, 0, 11, 80, 250], width: 145, height: 11 },
                { str: 'RIGHT_2 Second column line two.', transform: [11, 0, 0, 11, 80, 232], width: 145, height: 11 },
              ],
            };
          },
        };
      },
    };
    const negRes = await extractPdfFromBytes(new Uint8Array([1]), 'NegView', 'https://example.com/neg.pdf', {
      getDocument: () => ({ promise: Promise.resolve(mockNegOriginPdf) }),
    });
    assert.equal(negRes.kind, 'blocks');
    if (negRes.kind === 'blocks') {
      const joined = negRes.blocks.map((b) => b.text).join('\n');
      assert.equal(negRes.blocks[0].kind, 'h1');
      assert.equal(negRes.blocks[0].text, 'Centered Title');
      assert.ok(joined.includes('LEFT_1 First column line one.'));
      const l1 = joined.indexOf('LEFT_1');
      const l2 = joined.indexOf('LEFT_2');
      const r1 = joined.indexOf('RIGHT_1');
      assert.ok(l1 >= 0 && l2 > l1 && r1 > l2, `Unexpected negative-origin order:\n${joined}`);
    }

    // 2. Real pdf-lib 90° and 270° rotated text parsed via pdfjs-dist
    const rotDoc = await PDFDocument.create();
    const font = await rotDoc.embedFont(StandardFonts.Helvetica);
    const p1 = rotDoc.addPage([612, 792]);
    p1.drawText('Sideways', { x: 100, y: 200, size: 14, font, rotate: degrees(90) });
    p1.drawText('Text', { x: 100, y: 266, size: 14, font, rotate: degrees(90) });
    p1.drawText('continues here.', { x: 120, y: 200, size: 14, font, rotate: degrees(90) });
    p1.drawText('Second paragraph.', { x: 160, y: 200, size: 14, font, rotate: degrees(90) });

    const p2 = rotDoc.addPage([612, 792]);
    p2.drawText('CW Top', { x: 400, y: 600, size: 14, font, rotate: degrees(-90) });
    p2.drawText('CW End', { x: 400, y: 538, size: 14, font, rotate: degrees(-90) });
    p2.drawText('continues down.', { x: 380, y: 600, size: 14, font, rotate: degrees(-90) });
    p2.drawText('CW Line2.', { x: 340, y: 600, size: 14, font, rotate: degrees(-90) });

    const rotBytes = await rotDoc.save();
    const rotRes = await extractPdfFromBytes(rotBytes, 'Rotated', 'https://example.com/rot.pdf', {
      getDocument: pdfjs.getDocument,
    });
    assert.equal(rotRes.kind, 'blocks');
    if (rotRes.kind === 'blocks') {
      const p1Texts = rotRes.blocks.filter((b) => b.pageNumber === 1).map((b) => b.text);
      const p2Texts = rotRes.blocks.filter((b) => b.pageNumber === 2).map((b) => b.text);
      assert.deepEqual(p1Texts, ['Sideways Text continues here.', 'Second paragraph.']);
      assert.deepEqual(p2Texts, ['CW Top CW End continues down.', 'CW Line2.']);
    }
  });
});

describe('Google Docs Extraction (gdocs-extractor.ts)', () => {
  const GDOC_URL = 'https://docs.google.com/document/u/0/d/1AbCdEfGhIjK/edit';

  it('extracts primary /export?format=html, maps p.title/p.subtitle, and strips #cmnt comments', async () => {
    const exportHtml = readFixture('gdocs-export.html');
    const editorDom = new JSDOM(
      '<!doctype html><html lang="en"><head><title>Quarterly Architecture Review - Google Docs</title></head><body></body></html>',
      { url: GDOC_URL },
    );

    const requestedUrls: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const reqUrl = String(input);
      requestedUrls.push(reqUrl);
      if (reqUrl.includes('/export?format=html')) {
        return new Response(exportHtml, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }
      return new Response('Not found', { status: 404 });
    };

    const payload = await extractGoogleDocs(editorDom.window.document, GDOC_URL, {
      fetchImpl: mockFetch,
    });

    assert.ok(requestedUrls[0].endsWith('/document/u/0/d/1AbCdEfGhIjK/export?format=html'));
    assert.equal(payload.kind, 'blocks');
    if (payload.kind !== 'blocks') return;

    assert.equal(payload.sourceType, 'gdocs');
    assert.equal(payload.blocks[0].kind, 'h1');
    assert.equal(payload.blocks[0].text, 'Quarterly Architecture Review');
    assert.equal(payload.blocks[1].kind, 'h2');
    assert.equal(payload.blocks[1].text, 'Platform Engineering & Read-Aloud Pipeline');
    assert.ok(payload.blocks.some((b) => b.kind === 'blockquote'));
    assert.ok(payload.blocks.some((b) => b.kind === 'li' && b.listIndex === 1));
    assert.ok(payload.blocks.some((b) => b.kind === 'li' && b.listIndex === 2 && b.isListEnd));

    const combined = payload.blocks.map((b) => b.text).join('\n');
    assert.equal(combined.includes('Reviewer comment'), false);
    assert.equal(combined.includes('Follow-up reply'), false);
    assert.equal(combined.includes('Second reviewer note'), false);
    assert.equal(combined.includes('[a]'), false);
    assert.equal(combined.includes('[b]'), false);
    assert.equal(combined.includes('[1]'), false);
    assert.equal(combined.includes('https://docs.example.com'), false);
  });

  it('falls back to multi-script DOCS_modelChunk parser when export returns 403', async () => {
    const modelHtml = readFixture('gdocs-modelchunk.html');
    const dom = new JSDOM(modelHtml, { url: GDOC_URL });

    const mockFetch: typeof fetch = async () =>
      new Response('Forbidden', { status: 403 });

    const payload = await extractGoogleDocs(dom.window.document, GDOC_URL, {
      fetchImpl: mockFetch,
    });

    assert.equal(payload.kind, 'blocks');
    if (payload.kind !== 'blocks') return;

    assert.equal(payload.sourceType, 'gdocs');
    assert.equal(payload.blocks[0].kind, 'h1');
    assert.equal(payload.blocks[0].text, 'Fallback Model Chunk Spec');

    const joined = payload.blocks.map((b) => b.text).join('\n');
    assert.ok(joined.includes('First paragraph reconstructed from DOCS_modelChunk.'));
    assert.ok(joined.includes('Second paragraph appended via DOCS_modelChunk.push'));
    assert.ok(joined.includes('Third paragraph inside multi-op chunk.'));
    assert.equal(joined.includes('[4]'), false);
    assert.equal(joined.includes('https://example.com'), false);
  });

  it('falls back to /mobilebasic, /export?format=txt, and single-quoted DOCS_modelChunk cleanly', async () => {
    const emptyShell = () =>
      new JSDOM(
        '<!doctype html><html><head><title>Doc - Google Docs</title></head><body></body></html>',
        { url: GDOC_URL },
      ).window.document;

    // /export?format=html 404 -> /mobilebasic 200
    const mobileRes = await extractGoogleDocs(emptyShell(), GDOC_URL, {
      fetchImpl: async (input) => {
        const u = String(input);
        if (u.includes('/mobilebasic')) {
          return new Response(
            '<div class="doc-content"><p class="title">Mobile Title</p><p>Mobile body text [1].</p></div>',
            { status: 200, headers: { 'content-type': 'text/html' } },
          );
        }
        return new Response('Not found', { status: 404 });
      },
    });
    assert.equal(mobileRes.kind, 'blocks');
    if (mobileRes.kind === 'blocks') {
      assert.equal(mobileRes.blocks[0].kind, 'h1');
      assert.equal(mobileRes.blocks[0].text, 'Mobile Title');
      assert.equal(mobileRes.blocks[1].text, 'Mobile body text.');
    }

    // /export?format=html & /mobilebasic 404 -> /export?format=txt 200
    const txtRes = await extractGoogleDocs(emptyShell(), GDOC_URL, {
      fetchImpl: async (input) => {
        const u = String(input);
        if (u.includes('format=txt')) {
          return new Response('# Plain Heading\n\nPlain text paragraph https://example.com.', {
            status: 200,
            headers: { 'content-type': 'text/plain' },
          });
        }
        return new Response('Not found', { status: 404 });
      },
    });
    assert.equal(txtRes.kind, 'blocks');
    if (txtRes.kind === 'blocks') {
      assert.equal(txtRes.blocks[0].kind, 'h1');
      assert.equal(txtRes.blocks[1].text, 'Plain text paragraph.');
    }

    // Single-quoted JS literal DOCS_modelChunk
    const singleQuoteDom = new JSDOM(
      `<!doctype html><html><head><title>SQ - Google Docs</title></head><body>
        <script>DOCS_modelChunk = [{'ty': 'is', 'ibi': 1, 's': 'Single quoted chunk text.\\n'}];</script>
      </body></html>`,
      { url: GDOC_URL },
    );
    const sqRes = await extractGoogleDocs(singleQuoteDom.window.document, GDOC_URL, {
      fetchImpl: async () => new Response('Forbidden', { status: 403 }),
    });
    assert.equal(sqRes.kind, 'blocks');
    if (sqRes.kind === 'blocks') {
      assert.equal(sqRes.blocks[0].text, 'Single quoted chunk text.');
    }
  });

  it('falls back to accessible DOM (.kix-paragraphrenderer) and classifies GDOCS_EXPORT_FORBIDDEN when blocked & empty', async () => {
    const kixDom = new JSDOM(
      `<!doctype html><html><head><title>Kix Doc - Google Docs</title></head><body>
        <div class="kix-paragraphrenderer"><span class="kix-lineview-content">Accessible\u200B first line.</span></div>
        <div class="kix-paragraphrenderer"><span class="kix-lineview-content">Accessible second line.</span></div>
      </body></html>`,
      { url: GDOC_URL },
    );

    const forbiddenFetch: typeof fetch = async () =>
      new Response('Forbidden', { status: 403 });

    const kixPayload = await extractGoogleDocs(kixDom.window.document, GDOC_URL, {
      fetchImpl: forbiddenFetch,
    });
    assert.equal(kixPayload.kind, 'blocks');
    if (kixPayload.kind === 'blocks') {
      assert.equal(kixPayload.blocks.length, 2);
      assert.equal(kixPayload.blocks[0].text, 'Accessible first line.');
    }

    // Empty DOM + 403 export -> GDOCS_EXPORT_FORBIDDEN
    const lockedDom = new JSDOM(
      `<!doctype html><html><head><title>Locked - Google Docs</title></head><body><canvas></canvas></body></html>`,
      { url: GDOC_URL },
    );
    const forbiddenPayload = await extractGoogleDocs(lockedDom.window.document, GDOC_URL, {
      fetchImpl: forbiddenFetch,
    });
    assert.equal(forbiddenPayload.kind, 'error');
    if (forbiddenPayload.kind === 'error') {
      assert.equal(forbiddenPayload.errorCode, 'GDOCS_EXPORT_FORBIDDEN');
    }

    // Empty selection on canvas Docs -> EMPTY_CONTENT with guidance
    const emptySelPayload = await extractGoogleDocs(lockedDom.window.document, GDOC_URL, {
      mode: 'selection',
    });
    assert.equal(emptySelPayload.kind, 'error');
    if (emptySelPayload.kind === 'error') {
      assert.equal(emptySelPayload.errorCode, 'EMPTY_CONTENT');
      assert.ok(emptySelPayload.message.includes('Read selected text aloud'));
    }
  });
});

describe('Paste Extractor & Injected IIFE Bundle (paste-extractor.ts & extract-injected.ts)', () => {
  it('extractFromPlainText converts markdown headings, blockquotes, lists, and strips noise', () => {
    const md = [
      '# Main Paste Heading',
      '',
      'Opening paragraph with https://example.com and citation [1].',
      '',
      '```js',
      'const skipped = true;',
      '```',
      '',
      '> Quoted line one',
      '> Quoted line two',
      '',
      '- Item alpha',
      '- Item beta [note 2]',
    ].join('\n');

    const res = extractFromPlainText(md);
    assert.equal(res.title, 'Main Paste Heading');
    assert.deepEqual(
      res.blocks.map((b) => b.kind),
      ['h1', 'p', 'blockquote', 'li', 'li'],
    );
    assert.equal(res.blocks[1].text, 'Opening paragraph with and citation.');
    assert.equal(res.blocks[2].text, 'Quoted line one Quoted line two');
    assert.equal(res.blocks[3].listIndex, 1);
    assert.equal(res.blocks[4].listIndex, 2);
    assert.equal(res.blocks[4].isListEnd, true);
  });

  it('extractFromPlainText separates dotless short title lines into h2 without breaking wrapped prose', () => {
    const pasted = [
      'Key takeaway',
      'By building agents with Gemini platform, you automate complex workflows.',
      'This wrapped sentence continues',
      'on the next lowercase line cleanly.',
      'Sentence one ends with a period.',
      'Sentence two stays in the same paragraph.',
    ].join('\n');

    const res = extractFromPlainText(pasted);
    assert.deepEqual(res.blocks, [
      { kind: 'h2', headingLevel: 2, text: 'Key takeaway' },
      {
        kind: 'p',
        text: 'By building agents with Gemini platform, you automate complex workflows. This wrapped sentence continues on the next lowercase line cleanly. Sentence one ends with a period. Sentence two stays in the same paragraph.',
      },
    ]);
  });

  it('bytesToBase64 encodes multi-chunk (> 0x8000 bytes) buffers accurately and enforces MAX_PDF_BYTES', async () => {
    const big = new Uint8Array(100_000);
    for (let i = 0; i < big.length; i += 1) {
      big[i] = i % 251;
    }
    const encoded = bytesToBase64(big);
    const decoded = Buffer.from(encoded, 'base64');
    assert.equal(decoded.length, big.length);
    assert.equal(decoded[0], 0);
    assert.equal(decoded[99_999], 99_999 % 251);

    const pdfDom = new JSDOM(
      '<!doctype html><html><body><embed type="application/pdf" src="https://example.com/huge.pdf"></body></html>',
      { url: 'https://example.com/huge.pdf' },
    );
    const oversizedPayload = await runPageExtraction({
      mode: 'pdf',
      doc: pdfDom.window.document,
      url: 'https://example.com/huge.pdf',
      fetchImpl: async () =>
        new Response(new Uint8Array(0), {
          status: 200,
          headers: { 'content-length': String(MAX_PDF_BYTES + 1) },
        }),
    });
    assert.equal(oversizedPayload.kind, 'error');
    if (oversizedPayload.kind === 'error') {
      assert.equal(oversizedPayload.errorCode, 'PDF_TOO_LARGE');
    }
  });

  it('routes mode === "article" to PDF and Google Docs (bypassing selection for "Read Page")', async () => {
    const pdfDom = new JSDOM(
      `<!doctype html><html><head><title>Doc.pdf</title></head><body><embed type="application/pdf" src="https://example.com/doc.pdf"></body></html>`,
      { url: 'https://example.com/doc.pdf' },
    );
    const pdfBytes = new TextEncoder().encode('%PDF-1.4 article-mode');
    const pdfArticlePayload = await runPageExtraction({
      mode: 'article',
      selectionText: 'Should be bypassed when mode === article',
      doc: pdfDom.window.document,
      url: 'https://example.com/doc.pdf',
      fetchImpl: async () =>
        new Response(pdfBytes, {
          status: 200,
          headers: { 'content-length': String(pdfBytes.byteLength) },
        }),
    });
    assert.equal(pdfArticlePayload.kind, 'pdf_bytes');
    assert.equal(pdfArticlePayload.sourceType, 'pdf');

    const gdocsUrl = 'https://docs.google.com/document/d/1ReadPageDocId/edit';
    const gdocsDom = new JSDOM(
      `<!doctype html><html><head><title>GDoc - Google Docs</title></head><body><p>Selected fallback</p></body></html>`,
      { url: gdocsUrl },
    );
    const gdocsArticlePayload = await runPageExtraction({
      mode: 'article',
      selectionText: 'Should be bypassed for Google Docs Read Page',
      doc: gdocsDom.window.document,
      url: gdocsUrl,
      fetchImpl: async () =>
        new Response('<p class="title">Full Doc Title</p><p>Full doc paragraph.</p>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        }),
    });
    assert.equal(gdocsArticlePayload.kind, 'blocks');
    if (gdocsArticlePayload.kind === 'blocks') {
      assert.equal(gdocsArticlePayload.sourceType, 'gdocs');
      assert.equal(gdocsArticlePayload.blocks[0].kind, 'h1');
      assert.equal(gdocsArticlePayload.blocks[0].text, 'Full Doc Title');
    }
  });

  it('bundled src/content/extract-injected.ts executes idempotently as an IIFE across re-injections', async () => {
    const built = await esbuild.build({
      entryPoints: [path.join(ROOT_DIR, 'src', 'content', 'extract-injected.ts')],
      bundle: true,
      format: 'iife',
      platform: 'browser',
      target: 'chrome120',
      write: false,
    });
    const bundleCode = built.outputFiles[0].text;
    const html = readFixture('article.html');
    const dom = new JSDOM(html, { url: 'https://example.com/article' });

    const sandbox: Record<string, unknown> = {
      document: dom.window.document,
      location: dom.window.location,
      DOMParser: dom.window.DOMParser,
      URL,
      Buffer,
      btoa: (str: string) => Buffer.from(str, 'binary').toString('base64'),
      fetch: globalThis.fetch,
      console,
    };
    sandbox.globalThis = sandbox;
    const context = vm.createContext(sandbox);

    // Execute IIFE twice to confirm idempotency (no Identifier already declared error)
    vm.runInContext(bundleCode, context);
    vm.runInContext(bundleCode, context);

    const fn = sandbox.__chromeReaderExtract as (opts?: {
      mode?: string;
    }) => Promise<{ kind: string; sourceType?: string; blocks?: Array<{ kind: string }> }>;
    assert.equal(typeof fn, 'function');

    const payload = await fn({ mode: 'auto' });
    assert.equal(payload.kind, 'blocks');
    assert.equal(payload.sourceType, 'article');
    assert.ok((payload.blocks?.length ?? 0) >= 5);
  });
});
