import type { BlockKind, ExtractionMode, RawBlock, RawExtractionPayload } from '../shared/types.js';
import {
  cleanSpokenText,
  stripBoilerplateFromRoot,
  walkSemanticBlocks,
} from './noise-filter.js';
import { extractFromPlainText } from './paste-extractor.js';
import { extractSelection } from './selection-extractor.js';

const GDOCS_URL_RE = /docs\.google\.com\/document\/(?:u\/(\d+)\/)?d\/([^/?#]+)/i;

function getDomParser(doc: Document): typeof DOMParser {
  const Parser = doc.defaultView?.DOMParser ?? globalThis.DOMParser;
  if (!Parser) {
    throw new Error('DOMParser is unavailable in the current environment.');
  }
  return Parser;
}

function cleanGdocsTitle(rawTitle: string, fallback: string): string {
  const stripped = rawTitle.replace(/\s*-\s*Google Docs\s*$/i, '').trim();
  return cleanSpokenText(stripped) || fallback;
}

function stripGdocsComments(rootDoc: Document): void {
  // 1. Remove trailing comment container blocks holding <a id="cmnt..."> BEFORE removing ref anchors
  //    (comment anchors themselves often carry href="#cmnt_refN")
  const commentAnchors = Array.from(
    rootDoc.querySelectorAll('a[id^="cmnt"]'),
  ).filter((a) => !a.id.startsWith('cmnt_ref'));

  for (const anchor of commentAnchors) {
    if (!anchor.isConnected) {
      continue;
    }
    const closestDiv = anchor.closest('div');
    if (
      closestDiv &&
      closestDiv.tagName.toUpperCase() === 'DIV' &&
      !closestDiv.classList.contains('doc-content') &&
      closestDiv.id !== 'contents' &&
      closestDiv.querySelector('div') === null &&
      closestDiv.querySelector('p.title, p.subtitle, h1, h2, h3') === null &&
      closestDiv.firstElementChild?.contains(anchor)
    ) {
      closestDiv.remove();
      continue;
    }

    const closestP = anchor.closest('p');
    if (closestP) {
      closestP.remove();
    } else {
      anchor.remove();
    }
  }

  // 2. Remove remaining inline comment reference anchors & superscripts ([a], [b], etc.)
  const refAnchors = Array.from(
    rootDoc.querySelectorAll('a[href^="#cmnt"], a[id^="cmnt_ref"]'),
  );
  for (const anchor of refAnchors) {
    if (!anchor.isConnected) {
      continue;
    }
    const sup = anchor.closest('sup');
    if (sup && sup.textContent?.trim() === anchor.textContent?.trim()) {
      sup.remove();
    } else if (sup && sup.querySelectorAll('a').length === 1) {
      sup.remove();
    } else {
      anchor.remove();
    }
  }
}

function isLoginOrErrorHtml(resUrl: string | undefined, html: string): boolean {
  if (resUrl && /accounts\.google\.com/i.test(resUrl)) {
    return true;
  }
  if (/ServiceLogin|signin\/v2|accounts\.google\.com\/v3\/signin/i.test(html)) {
    return true;
  }
  return false;
}

function extractBalancedLiteral(
  source: string,
  startIdx: number,
): { literal: string; endIdx: number } | null {
  let i = startIdx;
  while (i < source.length && /\s/.test(source[i])) {
    i += 1;
  }
  if (i >= source.length) {
    return null;
  }

  const openCh = source[i];
  if (openCh === '"' || openCh === "'") {
    let j = i + 1;
    while (j < source.length) {
      const ch = source[j];
      if (ch === '\\') {
        j += 2;
        continue;
      }
      if (ch === openCh) {
        return { literal: source.slice(i, j + 1), endIdx: j + 1 };
      }
      j += 1;
    }
    return null;
  }

  if (openCh !== '[' && openCh !== '{') {
    return null;
  }

  let depth = 0;
  let quote: string | null = null;
  for (let j = i; j < source.length; j += 1) {
    const ch = source[j];
    if (quote !== null) {
      if (ch === '\\') {
        j += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '[' || ch === '{') {
      depth += 1;
    } else if (ch === ']' || ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return { literal: source.slice(i, j + 1), endIdx: j + 1 };
      }
    }
  }
  return null;
}

/**
 * CSP-safe mini recursive-descent parser for JS object/array literals
 * (handles valid JSON as well as single-quoted strings, unquoted keys,
 * and trailing commas without eval/new Function).
 */
function parseSafeJsLiteral(input: string): unknown {
  try {
    return JSON.parse(input);
  } catch {
    // Fall back to safe AST parser below
  }

  let pos = 0;
  const len = input.length;

  function skipWs(): void {
    while (pos < len && /\s/.test(input[pos])) {
      pos += 1;
    }
  }

  function parseString(quoteChar: string): string {
    pos += 1; // consume opening quote
    let out = '';
    while (pos < len) {
      const ch = input[pos];
      if (ch === quoteChar) {
        pos += 1;
        return out;
      }
      if (ch === '\\') {
        pos += 1;
        if (pos >= len) break;
        const esc = input[pos];
        pos += 1;
        switch (esc) {
          case 'n':
            out += '\n';
            break;
          case 'r':
            out += '\r';
            break;
          case 't':
            out += '\t';
            break;
          case 'b':
            out += '\b';
            break;
          case 'f':
            out += '\f';
            break;
          case '\\':
          case "'":
          case '"':
          case '/':
            out += esc;
            break;
          case 'u': {
            const hex = input.slice(pos, pos + 4);
            if (/^[0-9a-fA-F]{4}$/.test(hex)) {
              out += String.fromCharCode(Number.parseInt(hex, 16));
              pos += 4;
            } else {
              out += 'u';
            }
            break;
          }
          case 'x': {
            const hex = input.slice(pos, pos + 2);
            if (/^[0-9a-fA-F]{2}$/.test(hex)) {
              out += String.fromCharCode(Number.parseInt(hex, 16));
              pos += 2;
            } else {
              out += 'x';
            }
            break;
          }
          default:
            out += esc;
        }
      } else {
        out += ch;
        pos += 1;
      }
    }
    throw new Error('Unterminated string literal');
  }

  function parseValue(): unknown {
    skipWs();
    if (pos >= len) {
      throw new Error('Unexpected end of input');
    }
    const ch = input[pos];
    if (ch === '"' || ch === "'") {
      return parseString(ch);
    }
    if (ch === '[') {
      pos += 1;
      const arr: unknown[] = [];
      skipWs();
      while (pos < len && input[pos] !== ']') {
        arr.push(parseValue());
        skipWs();
        if (input[pos] === ',') {
          pos += 1;
          skipWs();
        } else {
          break;
        }
      }
      if (input[pos] !== ']') {
        throw new Error('Expected ]');
      }
      pos += 1;
      return arr;
    }
    if (ch === '{') {
      pos += 1;
      const obj: Record<string, unknown> = {};
      skipWs();
      while (pos < len && input[pos] !== '}') {
        let key: string;
        if (input[pos] === '"' || input[pos] === "'") {
          key = parseString(input[pos]);
        } else {
          const start = pos;
          while (pos < len && /[A-Za-z0-9_$]/.test(input[pos])) {
            pos += 1;
          }
          if (pos === start) {
            throw new Error('Expected object key');
          }
          key = input.slice(start, pos);
        }
        skipWs();
        if (input[pos] !== ':') {
          throw new Error('Expected :');
        }
        pos += 1;
        obj[key] = parseValue();
        skipWs();
        if (input[pos] === ',') {
          pos += 1;
          skipWs();
        } else {
          break;
        }
      }
      if (input[pos] !== '}') {
        throw new Error('Expected }');
      }
      pos += 1;
      return obj;
    }

    // Primitives: number, true, false, null, undefined
    const rest = input.slice(pos);
    const numMatch = rest.match(/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/);
    if (numMatch) {
      pos += numMatch[0].length;
      return Number(numMatch[0]);
    }
    for (const [kw, val] of [
      ['true', true],
      ['false', false],
      ['null', null],
      ['undefined', undefined],
    ] as const) {
      if (rest.startsWith(kw) && !/[A-Za-z0-9_$]/.test(rest[kw.length] ?? '')) {
        pos += kw.length;
        return val;
      }
    }
    throw new Error(`Unexpected token at ${pos}`);
  }

  return parseValue();
}

interface ModelChunkOp {
  ty?: string;
  s?: string;
  ibi?: number;
  st?: string;
  si?: number;
  ei?: number;
  sm?: Record<string, unknown>;
  mts?: unknown[];
}

function collectModelOps(value: unknown, out: ModelChunkOp[]): void {
  if (Array.isArray(value)) {
    for (const item of value) {
      collectModelOps(item, out);
    }
    return;
  }
  if (value && typeof value === 'object') {
    const op = value as ModelChunkOp;
    if (op.ty === 'mlti' && Array.isArray(op.mts)) {
      collectModelOps(op.mts, out);
      return;
    }
    out.push(op);
  }
}

function extractFromModelChunks(doc: Document): RawBlock[] {
  const scripts = Array.from(doc.querySelectorAll('script'));
  const ops: ModelChunkOp[] = [];

  for (const script of scripts) {
    const code = script.textContent ?? '';
    if (!code.includes('DOCS_modelChunk')) {
      continue;
    }
    const triggerRe = /\bDOCS_modelChunk\s*(?:=\s*|\.push\s*\(\s*)/g;
    let match: RegExpExecArray | null;
    while ((match = triggerRe.exec(code)) !== null) {
      let scanFrom = match.index + match[0].length;
      while (scanFrom < code.length && /\s/.test(code[scanFrom])) {
        scanFrom += 1;
      }
      if (code.slice(scanFrom).startsWith('JSON.parse(')) {
        scanFrom += 'JSON.parse('.length;
      }
      const extracted = extractBalancedLiteral(code, scanFrom);
      if (!extracted) {
        continue;
      }
      try {
        let parsed = parseSafeJsLiteral(extracted.literal);
        if (typeof parsed === 'string') {
          const trimmed = parsed.trim();
          if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
            parsed = parseSafeJsLiteral(trimmed);
          } else {
            ops.push({ ty: 'is', s: parsed });
            continue;
          }
        }
        collectModelOps(parsed, ops);
      } catch {
        // Ignore unparseable non-data script fragments cleanly
      }
    }
  }

  if (ops.length === 0) {
    return [];
  }

  // Reconstruct contiguous text stream & collect heading style ranges
  let fullText = '';
  const headingMarkers: Array<{ pos1Based: number; level: 1 | 2 | 3 | 4 | 5 | 6 }> = [];

  for (const op of ops) {
    if (op.ty === 'is' && typeof op.s === 'string') {
      fullText += op.s;
    } else if (
      op.ty === 'as' &&
      op.st === 'paragraph' &&
      op.sm &&
      typeof op.sm.ps_hd === 'number' &&
      op.sm.ps_hd >= 1 &&
      op.sm.ps_hd <= 6
    ) {
      const markerPos = typeof op.si === 'number' ? op.si : typeof op.ei === 'number' ? op.ei : -1;
      if (markerPos >= 1) {
        headingMarkers.push({
          pos1Based: markerPos,
          level: op.sm.ps_hd as 1 | 2 | 3 | 4 | 5 | 6,
        });
      }
    }
  }

  if (!fullText) {
    return [];
  }

  // Split by newlines while tracking 1-based character offsets for heading attribution
  const cleanedRaw = fullText
    .replace(/\u000b/g, '\n')
    .replace(/[\u0000-\u0008\u000c\u000e-\u001f]/g, '');

  const blocks: RawBlock[] = [];
  let cursor = 0;
  const lines = cleanedRaw.split('\n');
  for (const rawLine of lines) {
    const start1 = cursor + 1;
    const end1 = cursor + rawLine.length + 1;
    cursor = end1;

    const cleaned = cleanSpokenText(rawLine);
    if (!cleaned) {
      continue;
    }

    const matchingHeading = headingMarkers.find(
      (h) => h.pos1Based >= start1 && h.pos1Based <= end1,
    );
    if (matchingHeading) {
      blocks.push({
        kind: `h${matchingHeading.level}` as BlockKind,
        headingLevel: matchingHeading.level,
        text: cleaned,
      });
    } else {
      blocks.push({ kind: 'p', text: cleaned });
    }
  }

  return blocks;
}

function extractFromAccessibleDom(doc: Document): RawBlock[] {
  const blocks: RawBlock[] = [];

  const paragraphs = Array.from(doc.querySelectorAll('.kix-paragraphrenderer'));
  if (paragraphs.length > 0) {
    for (const p of paragraphs) {
      const text = cleanSpokenText(p.textContent ?? '');
      if (text) {
        blocks.push({ kind: 'p', text });
      }
    }
    if (blocks.length > 0) {
      return blocks;
    }
  }

  const lineViews = Array.from(doc.querySelectorAll('.kix-lineview-content'));
  if (lineViews.length > 0) {
    for (const line of lineViews) {
      const text = cleanSpokenText(line.textContent ?? '');
      if (text) {
        blocks.push({ kind: 'p', text });
      }
    }
    if (blocks.length > 0) {
      return blocks;
    }
  }

  const ariaParagraphs = Array.from(doc.querySelectorAll('[role="paragraph"]'));
  if (ariaParagraphs.length > 0) {
    for (const p of ariaParagraphs) {
      const text = cleanSpokenText(p.textContent ?? '');
      if (text) {
        blocks.push({ kind: 'p', text });
      }
    }
    if (blocks.length > 0) {
      return blocks;
    }
  }

  const ariaLabels = Array.from(
    doc.querySelectorAll('svg [aria-label], canvas [aria-label], [role="document"] [aria-label]'),
  );
  const seen = new Set<string>();
  for (const el of ariaLabels) {
    const label = cleanSpokenText(el.getAttribute('aria-label') ?? '');
    if (label && !seen.has(label)) {
      seen.add(label);
      blocks.push({ kind: 'p', text: label });
    }
  }

  return blocks;
}

function parseExportedHtmlBlocks(
  doc: Document,
  html: string,
  fallbackTitle: string,
): { title: string; blocks: RawBlock[] } {
  const Parser = getDomParser(doc);
  const exportDoc = new Parser().parseFromString(html, 'text/html');
  stripGdocsComments(exportDoc);
  stripBoilerplateFromRoot(exportDoc);

  const root =
    exportDoc.querySelector('.doc-content') ??
    exportDoc.querySelector('#contents') ??
    exportDoc.body ??
    exportDoc.documentElement;

  const blocks = root ? walkSemanticBlocks(root, { mapGdocsTitleClasses: true }) : [];

  const titleFromDoc = cleanGdocsTitle(exportDoc.title || '', '');
  const titleFromHeading = blocks.find((b) => b.kind === 'h1')?.text ?? '';
  const resolvedTitle = titleFromHeading || titleFromDoc || fallbackTitle;

  return { title: resolvedTitle, blocks };
}

export async function extractGoogleDocs(
  doc: Document,
  url: string,
  options?: {
    mode?: ExtractionMode;
    selectionText?: string;
    fetchImpl?: typeof fetch;
  },
): Promise<RawExtractionPayload> {
  const mode = options?.mode ?? 'auto';
  const htmlLang = doc.documentElement?.lang?.trim() || undefined;
  const docTitle = cleanGdocsTitle(doc.title || '', url);

  // 1. Selection mode first
  if (mode === 'selection') {
    const sel = extractSelection(doc, url, options?.selectionText);
    if (sel.blocks.length > 0) {
      return {
        kind: 'blocks',
        sourceType: 'selection',
        title: cleanGdocsTitle(sel.title, docTitle),
        url,
        ...(sel.htmlLang ? { htmlLang: sel.htmlLang } : {}),
        blocks: sel.blocks,
      };
    }
    return {
      kind: 'error',
      errorCode: 'EMPTY_CONTENT',
      url,
      message:
        'No readable selection found in Google Docs. In canvas mode, highlight text, right-click it, and choose "Read selected text aloud", or use "Read Page".',
    };
  }

  const fetchFn = options?.fetchImpl ?? globalThis.fetch;
  const match = url.match(GDOCS_URL_RE);
  let exportForbidden = false;

  if (match && typeof fetchFn === 'function') {
    const userSegment = match[1] ? `/u/${match[1]}` : '';
    const docId = match[2];
    let origin = 'https://docs.google.com';
    try {
      origin = new URL(url).origin;
    } catch {
      origin = 'https://docs.google.com';
    }

    // 2. Primary Strategy: Same-origin HTML Export
    const htmlExportUrl = `${origin}/document${userSegment}/d/${docId}/export?format=html`;
    try {
      const res = await fetchFn(htmlExportUrl, { credentials: 'include' });
      if (res.status === 401 || res.status === 403) {
        exportForbidden = true;
      } else if (res.ok) {
        const html = await res.text();
        if (isLoginOrErrorHtml(res.url, html)) {
          exportForbidden = true;
        } else if (/<[a-z][\s\S]*>/i.test(html)) {
          const parsed = parseExportedHtmlBlocks(doc, html, docTitle);
          if (parsed.blocks.length > 0) {
            return {
              kind: 'blocks',
              sourceType: 'gdocs',
              title: parsed.title,
              url,
              ...(htmlLang ? { htmlLang } : {}),
              blocks: parsed.blocks,
            };
          }
        }
      }
    } catch {
      // Fall through to secondary strategies
    }

    // 3a. Secondary Strategy: /mobilebasic
    const mobileBasicUrl = `${origin}/document${userSegment}/d/${docId}/mobilebasic`;
    try {
      const res = await fetchFn(mobileBasicUrl, { credentials: 'include' });
      if (res.status === 401 || res.status === 403) {
        exportForbidden = true;
      } else if (res.ok) {
        const html = await res.text();
        if (isLoginOrErrorHtml(res.url, html)) {
          exportForbidden = true;
        } else if (/<[a-z][\s\S]*>/i.test(html)) {
          const parsed = parseExportedHtmlBlocks(doc, html, docTitle);
          if (parsed.blocks.length > 0) {
            return {
              kind: 'blocks',
              sourceType: 'gdocs',
              title: parsed.title,
              url,
              ...(htmlLang ? { htmlLang } : {}),
              blocks: parsed.blocks,
            };
          }
        }
      }
    } catch {
      // Fall through
    }

    // 3b. Secondary Strategy: /export?format=txt
    const txtExportUrl = `${origin}/document${userSegment}/d/${docId}/export?format=txt`;
    try {
      const res = await fetchFn(txtExportUrl, { credentials: 'include' });
      if (res.status === 401 || res.status === 403) {
        exportForbidden = true;
      } else if (res.ok) {
        const txt = await res.text();
        if (isLoginOrErrorHtml(res.url, txt)) {
          exportForbidden = true;
        } else if (!/^\s*(?:<!doctype\s+html|<html)\b/i.test(txt)) {
          const parsed = extractFromPlainText(txt, docTitle);
          if (parsed.blocks.length > 0) {
            return {
              kind: 'blocks',
              sourceType: 'gdocs',
              title: parsed.title,
              url,
              ...(htmlLang ? { htmlLang } : {}),
              blocks: parsed.blocks,
            };
          }
        }
      }
    } catch {
      // Fall through
    }
  }

  // 4. Tertiary Strategy: DOCS_modelChunk <script> parser (CSP-safe)
  const modelBlocks = extractFromModelChunks(doc);
  if (modelBlocks.length > 0) {
    return {
      kind: 'blocks',
      sourceType: 'gdocs',
      title: docTitle,
      url,
      ...(htmlLang ? { htmlLang } : {}),
      blocks: modelBlocks,
    };
  }

  // 5. Quaternary Strategy: Accessible DOM fallback
  const domBlocks = extractFromAccessibleDom(doc);
  if (domBlocks.length > 0) {
    return {
      kind: 'blocks',
      sourceType: 'gdocs',
      title: docTitle,
      url,
      ...(htmlLang ? { htmlLang } : {}),
      blocks: domBlocks,
    };
  }

  // 6. Failure classification
  if (exportForbidden) {
    return {
      kind: 'error',
      errorCode: 'GDOCS_EXPORT_FORBIDDEN',
      url,
      message:
        'Google Docs export is disabled by document permissions (401/403) and no readable DOM or model data was found. Enable copy/export on the document or copy and paste the text into the Side Panel.',
    };
  }

  return {
    kind: 'error',
    errorCode: 'EMPTY_CONTENT',
    url,
    message:
      'No readable content could be extracted from this Google Doc. Try selecting text or pasting it into the Side Panel.',
  };
}
