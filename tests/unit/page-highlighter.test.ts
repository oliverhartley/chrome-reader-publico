import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

import {
  createPageHighlighter,
  type HighlightLike,
  type HighlightRegistryLike,
} from '../../src/content/page-highlighter.js';
import {
  extractSelection,
  resolveHighlightableSelectionRanges,
} from '../../src/extraction/selection-extractor.js';
import { extractWebArticle } from '../../src/extraction/web-extractor.js';
import { buildDocumentModel } from '../../src/parsing/prosody-builder.js';
import {
  PAGE_HIGHLIGHT_BLOCK_NAME,
  PAGE_HIGHLIGHT_CHUNK_NAME,
} from '../../src/shared/constants.js';
import type { DocumentModel, SpeechChunk } from '../../src/shared/types.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '../..');

class MockHighlight implements HighlightLike {
  ranges: Range[];
  priority?: number;
  constructor(...ranges: Range[]) {
    this.ranges = ranges;
  }
  add(range: AbstractRange): void {
    this.ranges.push(range as Range);
  }
}

function createMockRegistry(): HighlightRegistryLike & {
  map: Map<string, MockHighlight>;
  get(name: string): MockHighlight | undefined;
} {
  const map = new Map<string, MockHighlight>();
  return {
    map,
    set(name, highlight) {
      map.set(name, highlight as MockHighlight);
    },
    delete(name) {
      return map.delete(name);
    },
    get(name) {
      return map.get(name);
    },
  };
}

function computeChunkPosInBlock(
  doc: DocumentModel,
  chunk: SpeechChunk,
): { startInBlock: number; occurrenceInBlock: number } {
  const blockText = doc.blocks[chunk.blockIndex]?.text ?? '';
  let searchFrom = 0;
  let occurrenceInBlock = 0;
  let startInBlock = 0;
  for (const c of doc.chunks) {
    if (c.blockIndex !== chunk.blockIndex) continue;
    const idx = blockText.indexOf(c.text, searchFrom);
    const resolvedIdx = idx >= 0 ? idx : searchFrom;
    if (c.index === chunk.index) {
      startInBlock = resolvedIdx;
      break;
    }
    if (c.text === chunk.text) {
      occurrenceInBlock += 1;
    }
    if (idx >= 0) {
      searchFrom = idx + c.text.length;
    }
  }
  return { startInBlock, occurrenceInBlock };
}

function buildDocFromBlocks(
  url: string,
  title: string,
  sourceType: 'article' | 'selection',
  blocks: ReturnType<typeof extractWebArticle>['blocks'],
): DocumentModel {
  return buildDocumentModel({
    docId: 'doc_hl_test',
    title,
    url,
    sourceType,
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

describe('In-Page Highlighter (page-highlighter.ts)', () => {
  it('highlights headings, paragraphs, stripped URLs/citations, blockquotes, list items, and figcaptions without mutating DOM', () => {
    const html = fs.readFileSync(
      path.join(ROOT_DIR, 'tests', 'fixtures', 'article.html'),
      'utf8',
    );
    const dom = new JSDOM(html, { url: 'https://example.com/article' });
    const doc = dom.window.document;
    const initialBodyHtml = doc.body.innerHTML;

    const extracted = extractWebArticle(doc, 'https://example.com/article');
    const model = buildDocFromBlocks(
      'https://example.com/article',
      extracted.title,
      'article',
      extracted.blocks,
    );

    const registry = createMockRegistry();
    const highlighter = createPageHighlighter({
      doc,
      win: dom.window as unknown as Window,
      highlightCtor: MockHighlight,
      highlights: registry,
    });
    highlighter.prepareArticleSession(extracted.blocks);

    for (const chunk of model.chunks) {
      const block = model.blocks[chunk.blockIndex];
      const { startInBlock, occurrenceInBlock } = computeChunkPosInBlock(
        model,
        chunk,
      );
      highlighter.highlightChunk({
        target: 'content',
        type: 'CR_HIGHLIGHT_CHUNK',
        docId: model.docId,
        blockIndex: chunk.blockIndex,
        blockText: block.text,
        blockKind: block.kind,
        chunkIndex: chunk.index,
        chunkText: chunk.text,
        chunkStartInBlock: startInBlock,
        chunkOccurrenceInBlock: occurrenceInBlock,
        autoScroll: false,
      });

      const chunkHl = registry.get(PAGE_HIGHLIGHT_CHUNK_NAME) as MockHighlight;
      const blockHl = registry.get(PAGE_HIGHLIGHT_BLOCK_NAME) as MockHighlight;
      assert.ok(chunkHl && chunkHl.ranges.length === 1, `Missing chunk highlight for chunk ${chunk.index}: ${chunk.text}`);
      assert.ok(blockHl && blockHl.ranges.length === 1, `Missing block highlight for chunk ${chunk.index}`);
      assert.equal(blockHl.priority, 1);
      assert.equal(chunkHl.priority, 2);

      const rangeText = chunkHl.ranges[0].toString().replace(/\s+/g, ' ').trim();
      assert.ok(rangeText.length > 0, `Empty range for chunk: ${chunk.text}`);
    }

    // Verify specific tricky chunks: stripped URL + [citation needed] and smart quotes/inline code
    const urlChunk = model.chunks.find((c) =>
      c.text.includes('Naively reading raw DOM text'),
    );
    assert.ok(urlChunk);
    const urlPos = computeChunkPosInBlock(model, urlChunk);
    highlighter.highlightChunk({
      target: 'content',
      type: 'CR_HIGHLIGHT_CHUNK',
      docId: model.docId,
      blockIndex: urlChunk.blockIndex,
      blockText: model.blocks[urlChunk.blockIndex].text,
      blockKind: urlChunk.blockKind,
      chunkIndex: urlChunk.index,
      chunkText: urlChunk.text,
      chunkStartInBlock: urlPos.startInBlock,
      chunkOccurrenceInBlock: urlPos.occurrenceInBlock,
      autoScroll: false,
    });
    const urlRangeText = (
      registry.get(PAGE_HIGHLIGHT_CHUNK_NAME) as MockHighlight
    ).ranges[0]
      .toString()
      .replace(/\s+/g, ' ');
    assert.match(urlRangeText, /Naively reading raw DOM text/);
    assert.match(urlRangeText, /\[citation needed\]\.$/);

    // Zero DOM mutation!
    assert.equal(doc.body.innerHTML, initialBodyHtml);

    // clear() removes both highlights
    highlighter.clear();
    assert.equal(registry.map.size, 0);
  });

  it('disambiguates repeated sentences within the same paragraph and repeated blocks sequentially', () => {
    const dom = new JSDOM(
      `<!doctype html><html><body><article>
        <p id="p1">Repeat me. Middle sentence here. Repeat me.</p>
        <p id="p2">Exact duplicate paragraph.</p>
        <p id="p3">Separator paragraph.</p>
        <p id="p4">Exact duplicate paragraph.</p>
      </article></body></html>`,
      { url: 'https://example.com/dup' },
    );
    const doc = dom.window.document;
    const extracted = extractWebArticle(doc, 'https://example.com/dup');
    const model = buildDocFromBlocks(
      'https://example.com/dup',
      extracted.title,
      'article',
      extracted.blocks,
    );

    const registry = createMockRegistry();
    const highlighter = createPageHighlighter({
      doc,
      win: dom.window as unknown as Window,
      highlightCtor: MockHighlight,
      highlights: registry,
    });
    highlighter.prepareArticleSession(extracted.blocks);

    // Chunk 0 ("Repeat me.") vs Chunk 2 ("Repeat me.") in #p1
    const firstRepeat = model.chunks[0];
    const secondRepeat = model.chunks[2];
    assert.equal(firstRepeat.text, 'Repeat me.');
    assert.equal(secondRepeat.text, 'Repeat me.');

    const p0 = computeChunkPosInBlock(model, firstRepeat);
    highlighter.highlightChunk({
      target: 'content',
      type: 'CR_HIGHLIGHT_CHUNK',
      docId: model.docId,
      blockIndex: firstRepeat.blockIndex,
      blockText: model.blocks[firstRepeat.blockIndex].text,
      blockKind: firstRepeat.blockKind,
      chunkIndex: firstRepeat.index,
      chunkText: firstRepeat.text,
      chunkStartInBlock: p0.startInBlock,
      chunkOccurrenceInBlock: p0.occurrenceInBlock,
      autoScroll: false,
    });
    const firstRange = (registry.get(PAGE_HIGHLIGHT_CHUNK_NAME) as MockHighlight)
      .ranges[0];
    assert.equal(firstRange.startOffset, 0);
    assert.equal(firstRange.toString(), 'Repeat me.');

    const p2 = computeChunkPosInBlock(model, secondRepeat);
    highlighter.highlightChunk({
      target: 'content',
      type: 'CR_HIGHLIGHT_CHUNK',
      docId: model.docId,
      blockIndex: secondRepeat.blockIndex,
      blockText: model.blocks[secondRepeat.blockIndex].text,
      blockKind: secondRepeat.blockKind,
      chunkIndex: secondRepeat.index,
      chunkText: secondRepeat.text,
      chunkStartInBlock: p2.startInBlock,
      chunkOccurrenceInBlock: p2.occurrenceInBlock,
      autoScroll: false,
    });
    const secondRange = (registry.get(PAGE_HIGHLIGHT_CHUNK_NAME) as MockHighlight)
      .ranges[0];
    assert.ok(secondRange.startOffset > firstRange.startOffset);
    assert.equal(secondRange.toString(), 'Repeat me.');

    // Repeated block #p4 vs #p2
    const dupBlockChunks = model.chunks.filter(
      (c) => c.text === 'Exact duplicate paragraph.',
    );
    assert.equal(dupBlockChunks.length, 2);

    const lastDup = dupBlockChunks[1];
    const pLast = computeChunkPosInBlock(model, lastDup);
    highlighter.highlightChunk({
      target: 'content',
      type: 'CR_HIGHLIGHT_CHUNK',
      docId: model.docId,
      blockIndex: lastDup.blockIndex,
      blockText: model.blocks[lastDup.blockIndex].text,
      blockKind: lastDup.blockKind,
      chunkIndex: lastDup.index,
      chunkText: lastDup.text,
      chunkStartInBlock: pLast.startInBlock,
      chunkOccurrenceInBlock: pLast.occurrenceInBlock,
      autoScroll: false,
    });
    const blockRange = (registry.get(PAGE_HIGHLIGHT_BLOCK_NAME) as MockHighlight)
      .ranges[0];
    assert.equal(
      blockRange.startContainer.parentElement?.id,
      'p4',
      'Second identical block should highlight #p4, not #p2',
    );
  });

  it('highlights nested <li> own text without highlighting child <ul> items', () => {
    const dom = new JSDOM(
      `<!doctype html><html><body><main>
        <h1>Nested List Demo</h1>
        <ul>
          <li id="outer-li">
            <p>Outer list item text.</p>
            <ul>
              <li id="inner-li">Inner nested item.</li>
            </ul>
          </li>
        </ul>
      </main></body></html>`,
      { url: 'https://example.com/list' },
    );
    const doc = dom.window.document;
    const extracted = extractWebArticle(doc, 'https://example.com/list');
    const model = buildDocFromBlocks(
      'https://example.com/list',
      extracted.title,
      'article',
      extracted.blocks,
    );

    const registry = createMockRegistry();
    const highlighter = createPageHighlighter({
      doc,
      win: dom.window as unknown as Window,
      highlightCtor: MockHighlight,
      highlights: registry,
    });
    highlighter.prepareArticleSession(extracted.blocks);

    const outerChunk = model.chunks.find((c) =>
      c.text.includes('Outer list item text.'),
    );
    assert.ok(outerChunk);
    const pos = computeChunkPosInBlock(model, outerChunk);
    highlighter.highlightChunk({
      target: 'content',
      type: 'CR_HIGHLIGHT_CHUNK',
      docId: model.docId,
      blockIndex: outerChunk.blockIndex,
      blockText: model.blocks[outerChunk.blockIndex].text,
      blockKind: outerChunk.blockKind,
      chunkIndex: outerChunk.index,
      chunkText: outerChunk.text,
      chunkStartInBlock: pos.startInBlock,
      chunkOccurrenceInBlock: pos.occurrenceInBlock,
      autoScroll: false,
    });

    const blockHl = registry.get(PAGE_HIGHLIGHT_BLOCK_NAME) as MockHighlight;
    const blockText = blockHl.ranges[0].toString().replace(/\s+/g, ' ').trim();
    assert.equal(blockText, 'Outer list item text.');
    assert.equal(blockText.includes('Inner nested item'), false);
  });

  it('captures Selection ranges, clears unchanged native selection on highlight, and preserves modified selection', () => {
    const dom = new JSDOM(
      `<!doctype html><html><body>
        <p id="sel-p">First selected sentence. Second selected sentence.</p>
        <p id="other-p">User moved selection elsewhere.</p>
      </body></html>`,
      { url: 'https://example.com/sel' },
    );
    const doc = dom.window.document;
    const win = dom.window as unknown as Window;
    const pNode = doc.getElementById('sel-p')!.firstChild as Text;
    const sel = win.getSelection()!;
    const r = doc.createRange();
    r.setStart(pNode, 0);
    r.setEnd(pNode, pNode.data.length);
    sel.removeAllRanges();
    sel.addRange(r);

    const extracted = extractSelection(doc, 'https://example.com/sel');
    const model = buildDocFromBlocks(
      'https://example.com/sel',
      extracted.title,
      'selection',
      extracted.blocks,
    );

    const registry = createMockRegistry();
    const highlighter = createPageHighlighter({
      doc,
      win,
      highlightCtor: MockHighlight,
      highlights: registry,
    });
    highlighter.prepareSelectionSession(extracted.blocks, sel);

    assert.equal(sel.rangeCount, 1);
    const c1 = model.chunks[1];
    const pos1 = computeChunkPosInBlock(model, c1);
    highlighter.highlightChunk({
      target: 'content',
      type: 'CR_HIGHLIGHT_CHUNK',
      docId: model.docId,
      blockIndex: c1.blockIndex,
      blockText: model.blocks[c1.blockIndex].text,
      blockKind: c1.blockKind,
      chunkIndex: c1.index,
      chunkText: c1.text,
      chunkStartInBlock: pos1.startInBlock,
      chunkOccurrenceInBlock: pos1.occurrenceInBlock,
      autoScroll: false,
    });

    // Unchanged native selection was cleared so CSS highlight is visible
    assert.equal(sel.rangeCount, 0);
    const chunkHl = registry.get(PAGE_HIGHLIGHT_CHUNK_NAME) as MockHighlight;
    assert.equal(chunkHl.ranges[0].toString(), 'Second selected sentence.');

    // Now test user changing selection before first highlight -> preserved!
    const otherNode = doc.getElementById('other-p')!.firstChild as Text;
    const r2 = doc.createRange();
    r2.setStart(pNode, 0);
    r2.setEnd(pNode, 24);
    sel.removeAllRanges();
    sel.addRange(r2);
    highlighter.prepareSelectionSession(extracted.blocks, sel);

    const userRange = doc.createRange();
    userRange.setStart(otherNode, 0);
    userRange.setEnd(otherNode, 10);
    sel.removeAllRanges();
    sel.addRange(userRange);

    highlighter.highlightChunk({
      target: 'content',
      type: 'CR_HIGHLIGHT_CHUNK',
      docId: model.docId,
      blockIndex: 0,
      blockText: model.blocks[0].text,
      blockKind: model.blocks[0].kind,
      chunkIndex: 0,
      chunkText: model.chunks[0].text,
      chunkStartInBlock: 0,
      chunkOccurrenceInBlock: 0,
      autoScroll: false,
    });
    assert.equal(sel.rangeCount, 1);
    assert.equal(sel.toString(), 'User moved');
  });

  it('gracefully no-ops without CSS.highlights, recovers detached elements, and scrolls only when out of comfort margin', () => {
    const dom = new JSDOM(
      `<!doctype html><html><body><article>
        <p id="p-a">Alpha sentence one. Alpha sentence two.</p>
      </article></body></html>`,
      { url: 'https://example.com/scroll' },
    );
    const doc = dom.window.document;
    const win = dom.window as unknown as Window;

    // 1. Missing CSS.highlights -> no throw
    const noopHl = createPageHighlighter({
      doc,
      win,
      highlights: null,
    });
    noopHl.prepareArticleSession([{ kind: 'p', text: 'Alpha sentence one. Alpha sentence two.' }]);
    noopHl.highlightChunk({
      target: 'content',
      type: 'CR_HIGHLIGHT_CHUNK',
      docId: 'd1',
      blockIndex: 0,
      blockText: 'Alpha sentence one. Alpha sentence two.',
      blockKind: 'p',
      chunkIndex: 0,
      chunkText: 'Alpha sentence one.',
      chunkStartInBlock: 0,
      chunkOccurrenceInBlock: 0,
      autoScroll: true,
    });
    noopHl.clear();

    // 2. Detached element recovery + autoScroll comfort margin
    const registry = createMockRegistry();
    const scrollCalls: Array<{ top?: number; behavior?: string }> = [];
    Object.defineProperty(win, 'innerHeight', { value: 800, configurable: true });
    (win as unknown as { scrollBy: (opts: { top?: number; behavior?: string }) => void }).scrollBy =
      (opts) => {
        scrollCalls.push(opts);
      };

    let mockTop = 300; // Inside [120, 680] comfort margin -> no scroll
    const origCreateRange = doc.createRange.bind(doc);
    doc.createRange = () => {
      const r = origCreateRange();
      r.getBoundingClientRect = () =>
        ({
          top: mockTop,
          bottom: mockTop + 20,
          left: 0,
          right: 100,
          width: 100,
          height: 20,
          x: 0,
          y: mockTop,
          toJSON: () => ({}),
        }) as DOMRect;
      return r;
    };

    const hl = createPageHighlighter({
      doc,
      win,
      highlightCtor: MockHighlight,
      highlights: registry,
    });
    hl.prepareArticleSession([{ kind: 'p', text: 'Alpha sentence one. Alpha sentence two.' }]);

    // Detach #p-a and replace with new element having same text
    const oldP = doc.getElementById('p-a')!;
    const newP = doc.createElement('p');
    newP.id = 'p-a-replacement';
    newP.textContent = 'Alpha sentence one. Alpha sentence two.';
    oldP.replaceWith(newP);

    hl.highlightChunk({
      target: 'content',
      type: 'CR_HIGHLIGHT_CHUNK',
      docId: 'd1',
      blockIndex: 0,
      blockText: 'Alpha sentence one. Alpha sentence two.',
      blockKind: 'p',
      chunkIndex: 0,
      chunkText: 'Alpha sentence one.',
      chunkStartInBlock: 0,
      chunkOccurrenceInBlock: 0,
      autoScroll: true,
    });
    assert.equal(
      (registry.get(PAGE_HIGHLIGHT_CHUNK_NAME) as MockHighlight).ranges[0].startContainer
        .parentElement?.id,
      'p-a-replacement',
    );
    assert.equal(scrollCalls.length, 0);

    // Move rect below comfort zone -> triggers gentle scrollBy
    mockTop = 760;
    hl.highlightChunk({
      target: 'content',
      type: 'CR_HIGHLIGHT_CHUNK',
      docId: 'd1',
      blockIndex: 0,
      blockText: 'Alpha sentence one. Alpha sentence two.',
      blockKind: 'p',
      chunkIndex: 1,
      chunkText: 'Alpha sentence two.',
      chunkStartInBlock: 20,
      chunkOccurrenceInBlock: 0,
      autoScroll: true,
    });
    assert.equal(scrollCalls.length, 1);
    assert.ok((scrollCalls[0].top ?? 0) > 0);
  });

  it('preserves native selection if Highlight creation fails or ranges are null, and skips DevSite widgets inside h1', () => {
    const dom = new JSDOM(
      `<!doctype html><html><body><article>
        <h1 id="ds-h1">Quickstart Guide <devsite-actions><devsite-feature-tooltip>Stay organized with collections</devsite-feature-tooltip></devsite-actions></h1>
        <p id="sel-p">Selectable sentence for highlight failure check.</p>
      </article></body></html>`,
      { url: 'https://docs.cloud.google.com/guide' },
    );
    const doc = dom.window.document;
    const win = dom.window as unknown as Window;
    const sel = win.getSelection()!;
    const pText = doc.getElementById('sel-p')!.firstChild as Text;
    const r = doc.createRange();
    r.setStart(pText, 0);
    r.setEnd(pText, pText.data.length);
    sel.removeAllRanges();
    sel.addRange(r);

    // 1. HighlightCtor throwing must preserve native selection
    const registry = createMockRegistry();
    class ThrowingHighlight implements HighlightLike {
      constructor() {
        throw new Error('Highlight failure');
      }
    }
    const hlThrow = createPageHighlighter({
      doc,
      win,
      highlightCtor: ThrowingHighlight,
      highlights: registry,
    });
    hlThrow.prepareSelectionSession(
      [{ kind: 'p', text: 'Selectable sentence for highlight failure check.' }],
      sel,
    );
    hlThrow.highlightChunk({
      target: 'content',
      type: 'CR_HIGHLIGHT_CHUNK',
      docId: 'd-throw',
      blockIndex: 0,
      blockText: 'Selectable sentence for highlight failure check.',
      blockKind: 'p',
      chunkIndex: 0,
      chunkText: 'Selectable sentence for highlight failure check.',
      chunkStartInBlock: 0,
      chunkOccurrenceInBlock: 0,
      autoScroll: false,
    });
    assert.equal(sel.rangeCount, 1);

    // 2. Unmatched block/chunk range must preserve native selection
    const hlMiss = createPageHighlighter({
      doc,
      win,
      highlightCtor: MockHighlight,
      highlights: registry,
    });
    hlMiss.prepareSelectionSession([{ kind: 'p', text: 'Missing' }], sel);
    // Force empty selectionRanges scenario by detaching or mismatching text
    const emptyDom = new JSDOM('<html><body><p id="x">   </p></body></html>');
    const emptyWin = emptyDom.window as unknown as Window;
    const emptySel = emptyWin.getSelection()!;
    const xr = emptyDom.window.document.createRange();
    xr.selectNodeContents(emptyDom.window.document.getElementById('x')!);
    emptySel.removeAllRanges();
    emptySel.addRange(xr);
    const hlEmpty = createPageHighlighter({
      doc: emptyDom.window.document,
      win: emptyWin,
      highlightCtor: MockHighlight,
      highlights: registry,
    });
    hlEmpty.prepareSelectionSession([{ kind: 'p', text: 'Nothing' }], emptySel);
    hlEmpty.highlightChunk({
      target: 'content',
      type: 'CR_HIGHLIGHT_CHUNK',
      docId: 'd-empty',
      blockIndex: 0,
      blockText: 'Nothing',
      blockKind: 'p',
      chunkIndex: 0,
      chunkText: 'Nothing',
      chunkStartInBlock: 0,
      chunkOccurrenceInBlock: 0,
      autoScroll: false,
    });
    assert.equal(emptySel.rangeCount, 1);

    // 3. DevSite widgets skipped when indexing/highlighting h1
    const hlDev = createPageHighlighter({
      doc,
      win,
      highlightCtor: MockHighlight,
      highlights: registry,
    });
    hlDev.prepareArticleSession([{ kind: 'h1', headingLevel: 1, text: 'Quickstart Guide' }]);
    hlDev.highlightChunk({
      target: 'content',
      type: 'CR_HIGHLIGHT_CHUNK',
      docId: 'd-dev',
      blockIndex: 0,
      blockText: 'Quickstart Guide',
      blockKind: 'h1',
      chunkIndex: 0,
      chunkText: 'Quickstart Guide',
      chunkStartInBlock: 0,
      chunkOccurrenceInBlock: 0,
      autoScroll: false,
    });
    const devRange = (registry.get(PAGE_HIGHLIGHT_CHUNK_NAME) as MockHighlight).ranges[0];
    assert.equal(devRange.toString().trim(), 'Quickstart Guide');
  });

  it('highlights Articulate Rise 360 headings/paragraphs, ARIA/class headings, and standalone bold paragraphs promoted to h3', () => {
    const dom = new JSDOM(
      `<!doctype html><html lang="en"><head><title>Rise Lesson</title></head><body><main>
        <div id="lesson-title" class="lesson-header__title">Rise Lesson</div>
        <div class="block-text__container">
          <div class="block-text__wrapper">
            <div class="block-text__heading">
              <h2 id="rise-h2-overview">
                <div class="brand--linkColor">
                  <div class="fr-view rise-tiptap">
                    <div><p><strong>Overview</strong></p></div>
                  </div>
                </div>
              </h2>
            </div>
            <div class="block-text__text">
              <p id="rise-p-overview">Teams adopt structured workflows to deliver consistent quality across releases.</p>
            </div>
          </div>
        </div>
        <div class="block-text__container">
          <div class="block-text__wrapper">
            <div class="block-text__heading">
              <h2 id="rise-h2-takeaway">
                <div class="brand--linkColor">
                  <div class="fr-view rise-tiptap">
                    <div><p><strong>Key takeaway</strong></p></div>
                  </div>
                </div>
              </h2>
            </div>
            <div class="block-text__text">
              <p id="rise-p-takeaway">By building agents with Gemini platform, you automate repetitive operations reliably.</p>
            </div>
          </div>
        </div>
        <div id="aria-hl" role="heading" aria-level="3">ARIA Section Heading</div>
        <div id="ql-hl" class="ql-headline-4">QL Headline Four</div>
        <div id="cls-hl" class="block-text__heading"><p>Class Only Rise Title</p></div>
        <p id="bold-h3"><strong>Standalone Bold Section</strong></p>
        <p id="bold-h3-body">Following paragraph confirms standalone bold section highlights cleanly.</p>
      </main></body></html>`,
      { url: 'https://rise.articulate.com/share/hl' },
    );
    const doc = dom.window.document;
    const initialBodyHtml = doc.body.innerHTML;
    const extracted = extractWebArticle(doc, 'https://rise.articulate.com/share/hl');
    const model = buildDocFromBlocks(
      'https://rise.articulate.com/share/hl',
      extracted.title,
      'article',
      extracted.blocks,
    );

    const registry = createMockRegistry();
    const highlighter = createPageHighlighter({
      doc,
      win: dom.window as unknown as Window,
      highlightCtor: MockHighlight,
      highlights: registry,
    });
    highlighter.prepareArticleSession(extracted.blocks);

    assert.equal(highlighter.getMatchedElementsCount(), extracted.blocks.length);

    for (const chunk of model.chunks) {
      const block = model.blocks[chunk.blockIndex];
      const { startInBlock, occurrenceInBlock } = computeChunkPosInBlock(model, chunk);
      highlighter.highlightChunk({
        target: 'content',
        type: 'CR_HIGHLIGHT_CHUNK',
        docId: model.docId,
        blockIndex: chunk.blockIndex,
        blockText: block.text,
        blockKind: block.kind,
        chunkIndex: chunk.index,
        chunkText: chunk.text,
        chunkStartInBlock: startInBlock,
        chunkOccurrenceInBlock: occurrenceInBlock,
        autoScroll: false,
      });

      const chunkHl = registry.get(PAGE_HIGHLIGHT_CHUNK_NAME) as MockHighlight;
      const blockHl = registry.get(PAGE_HIGHLIGHT_BLOCK_NAME) as MockHighlight;
      assert.ok(chunkHl && chunkHl.ranges.length === 1, `Missing chunk highlight for: ${chunk.text}`);
      assert.ok(blockHl && blockHl.ranges.length === 1, `Missing block highlight for: ${chunk.text}`);
      assert.equal(
        chunkHl.ranges[0].toString().replace(/\s+/g, ' ').trim(),
        chunk.text,
      );
    }

    assert.equal(doc.body.innerHTML, initialBodyHtml);
  });

  it('highlights open ShadowRoot selections and articles via adoptedStyleSheets without DOM mutation and cleans up on clear()', () => {
    const dom = new JSDOM(
      `<!doctype html><html><body><main>
        <div id="shadow-host"></div>
      </main></body></html>`,
      { url: 'https://skills.google/shadow-hl' },
    );
    const doc = dom.window.document;
    const win = dom.window as unknown as Window;
    const host = doc.getElementById('shadow-host')!;
    const sr = host.attachShadow({ mode: 'open' });
    sr.innerHTML = [
      '<h1 id="sr-h1">Shadow Course Title</h1>',
      '<p id="sr-p1">First shadow sentence. Second shadow sentence.</p>',
      '<h2 id="sr-h2">Shadow Section Heading</h2>',
      '<p id="sr-p2">Third shadow sentence in second section.</p>',
    ].join('');

    const initialBodyHtml = doc.body.innerHTML;
    const initialShadowHtml = sr.innerHTML;
    const prevCssSheet = (globalThis as Record<string, unknown>).CSSStyleSheet;

    class MockCSSStyleSheet {
      cssText = '';
      replaceSync(css: string): void {
        this.cssText = css;
      }
    }

    try {
      (globalThis as Record<string, unknown>).CSSStyleSheet = MockCSSStyleSheet;
      Object.defineProperty(win, 'CSSStyleSheet', {
        configurable: true,
        value: MockCSSStyleSheet,
      });
      if (!Array.isArray((sr as unknown as { adoptedStyleSheets?: unknown[] }).adoptedStyleSheets)) {
        Object.defineProperty(sr, 'adoptedStyleSheets', {
          configurable: true,
          writable: true,
          value: [],
        });
      }

      const startNode = sr.getElementById('sr-h1')!.firstChild!;
      const endNode = sr.getElementById('sr-p2')!.firstChild!;
      const sel = win.getSelection()!;
      Object.defineProperty(sel, 'getComposedRanges', {
        configurable: true,
        value: () => [
          {
            startContainer: startNode,
            startOffset: 0,
            endContainer: endNode,
            endOffset: endNode.textContent!.length,
            collapsed: false,
          },
        ],
      });

      const extractedSel = extractSelection(doc, 'https://skills.google/shadow-hl');
      assert.deepEqual(
        extractedSel.blocks.map((b) => b.kind),
        ['h1', 'p', 'h2', 'p'],
      );
      const resolvedRanges = resolveHighlightableSelectionRanges(doc);
      assert.ok(resolvedRanges.length >= 1);
      assert.equal(resolvedRanges[0].startContainer.getRootNode().nodeType, 11);

      const selModel = buildDocFromBlocks(
        'https://skills.google/shadow-hl',
        extractedSel.title,
        'selection',
        extractedSel.blocks,
      );
      const registry = createMockRegistry();
      const highlighter = createPageHighlighter({
        doc,
        win,
        highlightCtor: MockHighlight,
        highlights: registry,
      });

      // 1. Selection mode inside ShadowRoot
      highlighter.prepareSelectionSession(extractedSel.blocks, sel, resolvedRanges);
      for (const chunk of selModel.chunks) {
        const block = selModel.blocks[chunk.blockIndex];
        const pos = computeChunkPosInBlock(selModel, chunk);
        highlighter.highlightChunk({
          target: 'content',
          type: 'CR_HIGHLIGHT_CHUNK',
          docId: selModel.docId,
          blockIndex: chunk.blockIndex,
          blockText: block.text,
          blockKind: block.kind,
          chunkIndex: chunk.index,
          chunkText: chunk.text,
          chunkStartInBlock: pos.startInBlock,
          chunkOccurrenceInBlock: pos.occurrenceInBlock,
          autoScroll: false,
        });
        const chunkHl = registry.get(PAGE_HIGHLIGHT_CHUNK_NAME) as MockHighlight;
        const blockHl = registry.get(PAGE_HIGHLIGHT_BLOCK_NAME) as MockHighlight;
        assert.ok(chunkHl && chunkHl.ranges.length >= 1, `Missing Shadow chunk highlight for: ${chunk.text}`);
        assert.ok(blockHl && blockHl.ranges.length >= 1, `Missing Shadow block highlight for: ${chunk.text}`);
        assert.equal(
          chunkHl.ranges.map((r) => r.toString()).join('').replace(/\s+/g, ' ').trim(),
          chunk.text,
        );
      }

      const sheetsAfterSel = (sr as unknown as { adoptedStyleSheets: MockCSSStyleSheet[] }).adoptedStyleSheets;
      assert.equal(sheetsAfterSel.length, 1, 'Expected single deduplicated adoptedStyleSheet on ShadowRoot');
      assert.match(sheetsAfterSel[0].cssText, /::highlight\(chrome-reader-chunk\)/);
      assert.equal(sr.querySelectorAll('mark, style').length, 0);
      assert.equal(doc.body.innerHTML, initialBodyHtml);
      assert.equal(sr.innerHTML, initialShadowHtml);

      highlighter.clear();
      assert.equal(registry.map.size, 0);
      assert.equal(
        (sr as unknown as { adoptedStyleSheets: MockCSSStyleSheet[] }).adoptedStyleSheets.length,
        0,
      );

      // 2. Article mode inside ShadowRoot
      const articleBlocks = extractedSel.blocks;
      const articleModel = buildDocFromBlocks(
        'https://skills.google/shadow-hl',
        'Shadow Course Title',
        'article',
        articleBlocks,
      );
      highlighter.prepareArticleSession(articleBlocks);
      for (const chunk of articleModel.chunks) {
        const block = articleModel.blocks[chunk.blockIndex];
        const pos = computeChunkPosInBlock(articleModel, chunk);
        highlighter.highlightChunk({
          target: 'content',
          type: 'CR_HIGHLIGHT_CHUNK',
          docId: articleModel.docId,
          blockIndex: chunk.blockIndex,
          blockText: block.text,
          blockKind: block.kind,
          chunkIndex: chunk.index,
          chunkText: chunk.text,
          chunkStartInBlock: pos.startInBlock,
          chunkOccurrenceInBlock: pos.occurrenceInBlock,
          autoScroll: false,
        });
        const chunkHl = registry.get(PAGE_HIGHLIGHT_CHUNK_NAME) as MockHighlight;
        assert.ok(chunkHl && chunkHl.ranges.length >= 1);
        assert.equal(
          chunkHl.ranges.map((r) => r.toString()).join('').replace(/\s+/g, ' ').trim(),
          chunk.text,
        );
      }
      assert.equal(
        (sr as unknown as { adoptedStyleSheets: MockCSSStyleSheet[] }).adoptedStyleSheets.length,
        1,
      );
      highlighter.clear();
      assert.equal(
        (sr as unknown as { adoptedStyleSheets: MockCSSStyleSheet[] }).adoptedStyleSheets.length,
        0,
      );
      assert.equal(sr.innerHTML, initialShadowHtml);
    } finally {
      if (prevCssSheet === undefined) {
        delete (globalThis as Record<string, unknown>).CSSStyleSheet;
      } else {
        (globalThis as Record<string, unknown>).CSSStyleSheet = prevCssSheet;
      }
    }
  });

  it('supports cross-root Range[] highlighting across Light DOM, slotted content, and open ShadowRoots in multi-heading selections', () => {
    const dom = new JSDOM(
      `<!doctype html><html><body><main>
        <h1 id="light-h1">Introduction to AI Agents</h1>
        <wc-lesson id="wc-lesson"><span slot="inline">slotted phrase</span></wc-lesson>
        <p id="light-p">Trailing light paragraph sentence.</p>
      </main></body></html>`,
      { url: 'https://skills.google/cross-root-hl' },
    );
    const doc = dom.window.document;
    const win = dom.window as unknown as Window;
    const wc = doc.getElementById('wc-lesson')!;
    const sr = wc.attachShadow({ mode: 'open' });
    sr.innerHTML = [
      '<p id="sr-slotted-p">Shadow start <slot name="inline"></slot> shadow end.</p>',
      '<h2 id="sr-h2">Core Architecture</h2>',
      '<p id="sr-p2">Agents plan and execute tool calls.</p>',
    ].join('');

    const prevCssSheet = (globalThis as Record<string, unknown>).CSSStyleSheet;
    class MockCSSStyleSheet {
      cssText = '';
      replaceSync(css: string): void {
        this.cssText = css;
      }
    }

    try {
      (globalThis as Record<string, unknown>).CSSStyleSheet = MockCSSStyleSheet;
      Object.defineProperty(win, 'CSSStyleSheet', {
        configurable: true,
        value: MockCSSStyleSheet,
      });
      Object.defineProperty(sr, 'adoptedStyleSheets', {
        configurable: true,
        writable: true,
        value: [],
      });

      const startLight = doc.getElementById('light-h1')!.firstChild!;
      const endLight = doc.getElementById('light-p')!.firstChild!;
      const sel = win.getSelection()!;
      Object.defineProperty(sel, 'getComposedRanges', {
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

      const extracted = extractSelection(doc, 'https://skills.google/cross-root-hl');
      assert.deepEqual(
        extracted.blocks.map((b) => b.kind),
        ['h1', 'p', 'h2', 'p', 'p'],
      );
      const resolvedRanges = resolveHighlightableSelectionRanges(doc);
      assert.ok(resolvedRanges.length >= 2);

      const model = buildDocFromBlocks(
        'https://skills.google/cross-root-hl',
        extracted.title,
        'selection',
        extracted.blocks,
      );
      const registry = createMockRegistry();
      const highlighter = createPageHighlighter({
        doc,
        win,
        highlightCtor: MockHighlight,
        highlights: registry,
      });
      highlighter.prepareSelectionSession(extracted.blocks, sel, resolvedRanges);

      for (const chunk of model.chunks) {
        const block = model.blocks[chunk.blockIndex];
        const pos = computeChunkPosInBlock(model, chunk);
        highlighter.highlightChunk({
          target: 'content',
          type: 'CR_HIGHLIGHT_CHUNK',
          docId: model.docId,
          blockIndex: chunk.blockIndex,
          blockText: block.text,
          blockKind: block.kind,
          chunkIndex: chunk.index,
          chunkText: chunk.text,
          chunkStartInBlock: pos.startInBlock,
          chunkOccurrenceInBlock: pos.occurrenceInBlock,
          autoScroll: false,
        });
        const chunkHl = registry.get(PAGE_HIGHLIGHT_CHUNK_NAME) as MockHighlight;
        const blockHl = registry.get(PAGE_HIGHLIGHT_BLOCK_NAME) as MockHighlight;
        assert.ok(chunkHl && chunkHl.ranges.length >= 1, `Missing cross-root chunk highlight: ${chunk.text}`);
        assert.ok(blockHl && blockHl.ranges.length >= 1, `Missing cross-root block highlight: ${chunk.text}`);

        // Every individual range must have startRoot === endRoot (valid single-root DOM Range)
        for (const r of [...chunkHl.ranges, ...blockHl.ranges]) {
          assert.equal(r.startContainer.getRootNode(), r.endContainer.getRootNode());
        }
        const combinedChunk = chunkHl.ranges
          .map((r) => r.toString())
          .join('')
          .replace(/\s+/g, ' ')
          .trim();
        assert.equal(combinedChunk, chunk.text);
      }

      assert.equal(
        (sr as unknown as { adoptedStyleSheets: MockCSSStyleSheet[] }).adoptedStyleSheets.length,
        1,
      );
      highlighter.clear();
      assert.equal(registry.map.size, 0);
      assert.equal(
        (sr as unknown as { adoptedStyleSheets: MockCSSStyleSheet[] }).adoptedStyleSheets.length,
        0,
      );
    } finally {
      if (prevCssSheet === undefined) {
        delete (globalThis as Record<string, unknown>).CSSStyleSheet;
      } else {
        (globalThis as Record<string, unknown>).CSSStyleSheet = prevCssSheet;
      }
    }
  });
});
