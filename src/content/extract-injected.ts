import { MAX_PDF_BYTES } from '../shared/constants.js';
import type { ExtractionMode, RawExtractionPayload, RuntimeMessage } from '../shared/types.js';
import { extractGoogleDocs } from '../extraction/gdocs-extractor.js';
import {
  extractSelection,
  hasEmbeddedIframeInComposedTree,
  hasReadableSelection,
  resolveHighlightableSelectionRanges,
} from '../extraction/selection-extractor.js';
import { extractWebArticle } from '../extraction/web-extractor.js';
import { createPageHighlighter } from './page-highlighter.js';

export interface ExtractInjectedOptions {
  mode?: ExtractionMode;
  selectionText?: string;
  doc?: Document;
  url?: string;
  fetchImpl?: typeof fetch;
}

const CHUNK_SIZE = 0x8000;

export function bytesToBase64(bytes: Uint8Array): string {
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
    const end = Math.min(i + CHUNK_SIZE, bytes.length);
    let chunkStr = '';
    for (let j = i; j < end; j += 1) {
      chunkStr += String.fromCharCode(bytes[j]);
    }
    parts.push(chunkStr);
  }
  const binary = parts.join('');
  if (typeof globalThis.btoa === 'function') {
    return globalThis.btoa(binary);
  }
  return Buffer.from(bytes).toString('base64');
}

function isPdfDocument(doc: Document): boolean {
  if (doc.contentType === 'application/pdf') {
    return true;
  }
  return (
    doc.querySelector(
      'embed[type="application/pdf"], embed[type="application/x-google-chrome-pdf"]',
    ) !== null
  );
}

function isGoogleDocsUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      parsed.hostname === 'docs.google.com' &&
      parsed.pathname.includes('/document/')
    );
  } catch {
    return /:\/\/docs\.google\.com\/document\//i.test(url);
  }
}

function hasNonEmptyDomSelection(doc: Document): boolean {
  return hasReadableSelection(doc);
}

type PageHighlighterInstance = ReturnType<typeof createPageHighlighter>;

interface ContentGlobalScope {
  __chromeReaderExtract?: (
    opts?: ExtractInjectedOptions,
  ) => Promise<RawExtractionPayload>;
  __chromeReaderHighlighter?: PageHighlighterInstance;
  __chromeReaderHighlightListenerRegistered?: boolean;
}

function getGlobalPageHighlighter(doc: Document): PageHighlighterInstance | null {
  if (typeof globalThis.document === 'undefined' || doc !== globalThis.document) {
    return null;
  }
  const g = globalThis as ContentGlobalScope;
  if (!g.__chromeReaderHighlighter) {
    g.__chromeReaderHighlighter = createPageHighlighter({ doc });
  }
  return g.__chromeReaderHighlighter;
}

export async function runPageExtraction(
  opts?: ExtractInjectedOptions,
): Promise<RawExtractionPayload> {
  const doc = opts?.doc ?? globalThis.document;
  const url = opts?.url ?? globalThis.location?.href ?? '';
  const fetchImpl = opts?.fetchImpl ?? globalThis.fetch;
  const mode: ExtractionMode = opts?.mode ?? 'auto';

  if (!doc) {
    return {
      kind: 'error',
      errorCode: 'UNKNOWN',
      url,
      message: 'No DOM document available in this execution context.',
    };
  }

  const highlighter = getGlobalPageHighlighter(doc);
  const isPdf = isPdfDocument(doc);
  const isGdocs = isGoogleDocsUrl(url);
  const hasSelectionText = Boolean(opts?.selectionText?.trim());
  const hasDomSelection = hasNonEmptyDomSelection(doc);

  // 1. Selection FIRST (mode === 'selection', or 'auto' with active selection on non-PDF page)
  if (
    mode === 'selection' ||
    (mode === 'auto' && !isPdf && (hasDomSelection || hasSelectionText))
  ) {
    if (isGdocs && !hasDomSelection && !hasSelectionText) {
      highlighter?.clear();
      return extractGoogleDocs(doc, url, {
        mode: 'selection',
        selectionText: opts?.selectionText,
        fetchImpl,
      });
    }

    const resolvedRanges = resolveHighlightableSelectionRanges(doc);
    const sel = extractSelection(doc, url, opts?.selectionText);
    if (sel.blocks.length > 0) {
      if (resolvedRanges.length > 0) {
        try {
          highlighter?.prepareSelectionSession(
            sel.blocks,
            doc.defaultView?.getSelection() ?? null,
            resolvedRanges,
          );
        } catch {
          highlighter?.clear();
        }
      } else {
        highlighter?.clear();
      }
      return {
        kind: 'blocks',
        sourceType: 'selection',
        title: sel.title,
        url,
        ...(sel.htmlLang ? { htmlLang: sel.htmlLang } : {}),
        blocks: sel.blocks,
      };
    }

    if (mode === 'selection') {
      highlighter?.clear();
      const hasEmbeddedIframe = !isPdf && hasEmbeddedIframeInComposedTree(doc);
      return {
        kind: 'error',
        errorCode: 'EMPTY_CONTENT',
        url,
        message: isPdf
          ? 'Chrome\'s built-in PDF viewer isolates highlighted text from the Side Panel Selection button. Right-click your highlighted text and choose "Read selected text aloud", or click "Read Page" to read the full PDF.'
          : hasEmbeddedIframe
            ? 'No readable text is currently selected in the main page. If your selection is inside an embedded frame, right-click the highlighted text and choose "Read selected text aloud".'
            : 'No readable text is currently selected on this page.',
      };
    }
  }

  // 2. PDF page extraction (fetch bytes with credentials & chunked Base64 encode)
  if (mode === 'pdf' || ((mode === 'auto' || mode === 'article') && isPdf)) {
    highlighter?.clear();
    if (url.startsWith('file:')) {
      return {
        kind: 'error',
        errorCode: 'FILE_ACCESS_REQUIRED',
        url,
        message:
          'Local file:// PDFs must be loaded from the extension origin or dropped into the Side Panel.',
      };
    }

    try {
      const response = await fetchImpl(url, { credentials: 'include' });
      if (!response.ok) {
        return {
          kind: 'error',
          errorCode: 'PDF_FETCH_FAILED',
          url,
          message: `Failed to fetch PDF bytes (HTTP ${response.status}).`,
        };
      }

      const contentLengthHeader = response.headers?.get('content-length');
      if (contentLengthHeader) {
        const declaredSize = Number.parseInt(contentLengthHeader, 10);
        if (Number.isFinite(declaredSize) && declaredSize > MAX_PDF_BYTES) {
          return {
            kind: 'error',
            errorCode: 'PDF_TOO_LARGE',
            url,
            message: `PDF exceeds the 25 MiB extraction limit (${Math.round(declaredSize / (1024 * 1024))} MiB).`,
          };
        }
      }

      const buffer = await response.arrayBuffer();
      if (buffer.byteLength > MAX_PDF_BYTES) {
        return {
          kind: 'error',
          errorCode: 'PDF_TOO_LARGE',
          url,
          message: `PDF exceeds the 25 MiB extraction limit (${Math.round(buffer.byteLength / (1024 * 1024))} MiB).`,
        };
      }

      const bytes = new Uint8Array(buffer);
      const base64 = bytesToBase64(bytes);
      return {
        kind: 'pdf_bytes',
        sourceType: 'pdf',
        title: doc.title?.trim() || url,
        url,
        byteLength: bytes.byteLength,
        base64,
      };
    } catch (err) {
      return {
        kind: 'error',
        errorCode: 'PDF_FETCH_FAILED',
        url,
        message: `Failed to fetch PDF bytes: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  // 3. Google Docs
  if (mode === 'gdocs' || ((mode === 'auto' || mode === 'article') && isGdocs)) {
    highlighter?.clear();
    return extractGoogleDocs(doc, url, {
      mode,
      selectionText: opts?.selectionText,
      fetchImpl,
    });
  }

  // 4. Web Article
  const article = extractWebArticle(doc, url);
  if (article.blocks.length === 0) {
    highlighter?.clear();
    return {
      kind: 'error',
      errorCode: 'EMPTY_CONTENT',
      url,
      message: 'No readable article text could be extracted from this page.',
    };
  }

  highlighter?.prepareArticleSession(article.blocks);
  return {
    kind: 'blocks',
    sourceType: 'article',
    title: article.title,
    url,
    ...(article.htmlLang ? { htmlLang: article.htmlLang } : {}),
    ...(article.byline ? { byline: article.byline } : {}),
    blocks: article.blocks,
  };
}

// Idempotent registration on globalThis for chrome.scripting.executeScript re-entry
(function registerChromeReaderExtract(): void {
  const g = globalThis as ContentGlobalScope;
  g.__chromeReaderExtract = runPageExtraction;

  if (typeof globalThis.document !== 'undefined' && !g.__chromeReaderHighlighter) {
    g.__chromeReaderHighlighter = createPageHighlighter({
      doc: globalThis.document,
    });
  }

  if (
    typeof chrome !== 'undefined' &&
    chrome.runtime?.onMessage?.addListener &&
    !g.__chromeReaderHighlightListenerRegistered
  ) {
    g.__chromeReaderHighlightListenerRegistered = true;
    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (
        !message ||
        typeof message !== 'object' ||
        (message as { target?: unknown }).target !== 'content'
      ) {
        return false;
      }

      const msg = message as Extract<RuntimeMessage, { target: 'content' }>;
      if (msg.type === 'CR_HIGHLIGHT_CHUNK') {
        g.__chromeReaderHighlighter?.highlightChunk(msg);
        sendResponse({ ok: true });
      } else if (msg.type === 'CR_HIGHLIGHT_CLEAR') {
        g.__chromeReaderHighlighter?.clear();
        sendResponse({ ok: true });
      }
      return false;
    });
  }
})();
