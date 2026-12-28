import type { BlockKind, RawBlock } from '../shared/types.js';
import {
  assignListIndices,
  cleanSpokenText,
  stripBoilerplateFromRoot,
  walkSemanticBlocks,
} from '../extraction/noise-filter.js';
import { extractFromPlainText } from '../extraction/paste-extractor.js';
import {
  extractWebArticle,
  normalizeHeadingsForReadability,
} from '../extraction/web-extractor.js';

const ATX_HEADING_RE = /^(#{1,6})\s+(.+?)(?:\s+#+)?\s*$/;
const SETEXT_H1_RE = /^={3,}\s*$/;
const SETEXT_H2_RE = /^-{3,}\s*$/;
const HR_RE = /^([*\-_])(?:\s*\1){2,}\s*$/;
const FENCE_OPEN_RE = /^(`{3,}|~{3,})(.*)$/;
const LIST_ITEM_RE = /^(?:[-*+•◦▪]|\d+[.)])\s+(.*)$/;
const TASK_PREFIX_RE = /^\[(?: |x|X)\]\s+/;
const BLOCKQUOTE_RE = /^>\s?(.*)$/;
const LINK_DEF_RE = /^\[[^\]]+\]:\s+\S+/;
const TABLE_SEP_RE = /^\|?(?:\s*:?-{2,}:?\s*\|)+\s*(?::?-{2,}:?\s*)?$/;
const TABLE_ROW_RE = /^\|.*\|$/;

const MD_LINK_RE = /(!)?\[([^\]\n]*)\]\(/g;
const MD_REF_LINK_RE = /!?\[([^\]\n]+)\]\[[^\]\n]*\]/g;
const MD_AUTOLINK_RE = /<(?:https?:\/\/|mailto:)[^>\s]+>/gi;
const HTML_COMMENT_RE = /<!--[\s\S]*?-->/g;
const HTML_BR_RE = /<br\s*\/?>/gi;
const HTML_TAG_RE = /<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s+[^<>]*)?>/g;

function extractBalancedMarkdownLinkDestination(
  text: string,
  parenStartIdx: number,
): number {
  let depth = 1;
  let i = parenStartIdx;
  while (i < text.length && depth > 0) {
    const ch = text[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '\n' || ch === '\r') {
      return -1;
    }
    if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
    i += 1;
  }
  return -1;
}

function stripMarkdownLinks(text: string): string {
  let out = '';
  let lastIdx = 0;
  MD_LINK_RE.lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = MD_LINK_RE.exec(text)) !== null) {
    const isImage = Boolean(match[1]);
    const label = match[2] ?? '';
    const destStart = match.index + match[0].length;
    const closeIdx = extractBalancedMarkdownLinkDestination(text, destStart);
    if (closeIdx === -1) {
      continue;
    }
    out += text.slice(lastIdx, match.index);
    if (isImage) {
      const cleanedAlt = label.trim();
      out += cleanedAlt ? cleanedAlt : ' ';
    } else {
      out += label;
    }
    lastIdx = closeIdx + 1;
    MD_LINK_RE.lastIndex = lastIdx;
  }

  out += text.slice(lastIdx);
  return out;
}

export function stripMarkdownInlineSyntax(raw: string): string {
  if (!raw) {
    return '';
  }

  let out = raw;
  out = out.replace(HTML_COMMENT_RE, ' ');
  out = out.replace(HTML_BR_RE, ' ');
  out = out.replace(MD_AUTOLINK_RE, ' ');
  out = stripMarkdownLinks(out);
  out = out.replace(MD_REF_LINK_RE, '$1');
  out = out.replace(HTML_TAG_RE, '');

  // Strip emphasis & strikethrough without breaking inline backtick code until cleanSpokenText handles backticks.
  out = out
    .replace(/\*\*\*([^*\n]+)\*\*\*/g, '$1')
    .replace(/___([^_\n]+)___/g, '$1')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/__([^_\n]+)__/g, '$1')
    .replace(/~~([^~\n]+)~~/g, '$1')
    .replace(/(^|[\s(\["'“‘—–-])\*([^*\n]+)\*(?=[\s.,;:!?)\]"'”’—–-]|$)/g, '$1$2')
    .replace(/(^|[\s(\["'“‘—–-])_([^_\n]+)_(?=[\s.,;:!?)\]"'”’—–-]|$)/g, '$1$2');

  // Unescape escaped Markdown punctuation
  out = out.replace(/\\([\\`*_{}\[\]()#+\-.!>~|])/g, '$1');

  return cleanSpokenText(out);
}

/**
 * Heuristically determines whether plain text uses Markdown formatting.
 */
export function looksLikeMarkdown(text: string): boolean {
  if (typeof text !== 'string' || text.trim().length === 0) {
    return false;
  }
  const normalized = text.replace(/\r\n?/g, '\n');

  if (/^#{1,6}\s+\S/m.test(normalized)) {
    return true;
  }
  if (/^[ \t]*(?:```|~~~)/m.test(normalized)) {
    return true;
  }
  if (/^[^\n]+\n(?:={3,}|-{3,})\s*$/m.test(normalized)) {
    return true;
  }
  if (/!?\[[^\]\n]+\]\([^\s)\n]+(?:\s+"[^"]*")?\)/.test(normalized)) {
    return true;
  }
  if (/^\|?(?:\s*:?-{2,}:?\s*\|)+\s*$/m.test(normalized)) {
    return true;
  }

  let signals = 0;
  if (/^[ \t]*>\s+\S/m.test(normalized)) {
    signals += 1;
  }
  const listLines = normalized.match(/^[ \t]*(?:[-*+]|\d+[.)])\s+\S/gm);
  if (listLines && listLines.length >= 2) {
    signals += 2;
  } else if (listLines && listLines.length === 1) {
    signals += 1;
  }
  if (/\*\*[^*\n]+\*\*|__[^_\n]+__|~~[^~\n]+~~/.test(normalized)) {
    signals += 1;
  }
  if (/`[^`\n]+`/.test(normalized)) {
    signals += 1;
  }
  if (/^[ \t]*([-*_])(?:\s*\1){2,}\s*$/m.test(normalized)) {
    signals += 1;
  }

  return signals >= 2;
}

function parseYamlFrontmatter(lines: string[]): {
  startLineIdx: number;
  frontmatterTitle?: string;
} {
  if (lines.length < 3 || lines[0].trim() !== '---') {
    return { startLineIdx: 0 };
  }
  const maxScan = Math.min(lines.length, 40);
  let closeIdx = -1;
  for (let i = 1; i < maxScan; i += 1) {
    const trimmed = lines[i].trim();
    if (trimmed === '---' || trimmed === '...') {
      closeIdx = i;
      break;
    }
  }
  if (closeIdx === -1) {
    return { startLineIdx: 0 };
  }

  let frontmatterTitle: string | undefined;
  for (let i = 1; i < closeIdx; i += 1) {
    const m = lines[i].match(/^title\s*:\s*(.+)$/i);
    if (m) {
      const raw = m[1].trim().replace(/^["']|["']$/g, '');
      const cleaned = cleanSpokenText(raw);
      if (cleaned) {
        frontmatterTitle = cleaned;
      }
      break;
    }
  }

  return {
    startLineIdx: closeIdx + 1,
    ...(frontmatterTitle ? { frontmatterTitle } : {}),
  };
}

/**
 * Extracts semantic blocks from Markdown text while stripping raw syntax,
 * links/URLs, HTML tags, and fenced code noise cleanly for speech synthesis.
 */
export function extractFromMarkdown(
  text: string,
  title?: string,
): { title: string; blocks: RawBlock[]; isMarkdown: boolean } {
  const normalized = (text ?? '').replace(/\r\n?/g, '\n');
  const isMarkdown = looksLikeMarkdown(normalized);

  if (!isMarkdown) {
    const plain = extractFromPlainText(normalized, title);
    return {
      title: plain.title,
      blocks: plain.blocks,
      isMarkdown: false,
    };
  }

  const lines = normalized.split('\n');
  const { startLineIdx, frontmatterTitle } = parseYamlFrontmatter(lines);
  const blocks: RawBlock[] = [];

  let paragraphLines: string[] = [];
  let quoteLines: string[] = [];
  let activeListLines: string[] | null = null;

  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;

  function flushParagraph(): void {
    if (paragraphLines.length === 0) {
      return;
    }
    const cleaned = stripMarkdownInlineSyntax(paragraphLines.join(' '));
    paragraphLines = [];
    if (cleaned) {
      blocks.push({ kind: 'p', text: cleaned });
    }
  }

  function flushQuote(): void {
    if (quoteLines.length === 0) {
      return;
    }
    const cleaned = stripMarkdownInlineSyntax(quoteLines.join(' '));
    quoteLines = [];
    if (cleaned) {
      blocks.push({ kind: 'blockquote', text: cleaned });
    }
  }

  function flushListItem(): void {
    if (!activeListLines || activeListLines.length === 0) {
      activeListLines = null;
      return;
    }
    const cleaned = stripMarkdownInlineSyntax(activeListLines.join(' '));
    activeListLines = null;
    if (cleaned) {
      blocks.push({ kind: 'li', text: cleaned });
    }
  }

  function flushAll(): void {
    flushParagraph();
    flushQuote();
    flushListItem();
  }

  for (let i = startLineIdx; i < lines.length; i += 1) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();

    // 1. Fenced code blocks: skip noisy code content cleanly
    if (inFence) {
      const closeMatch = trimmed.match(/^(`{3,}|~{3,})\s*$/);
      if (
        closeMatch &&
        closeMatch[1][0] === fenceChar &&
        closeMatch[1].length >= fenceLen
      ) {
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
      }
      continue;
    }

    const fenceMatch = trimmed.match(FENCE_OPEN_RE);
    if (fenceMatch) {
      flushAll();
      inFence = true;
      fenceChar = fenceMatch[1][0];
      fenceLen = fenceMatch[1].length;
      continue;
    }

    // 2. Blank line closes active blocks
    if (trimmed.length === 0) {
      flushAll();
      continue;
    }

    // 3. Skip reference link definitions: [id]: https://...
    if (LINK_DEF_RE.test(trimmed)) {
      flushAll();
      continue;
    }

    // 4. Setext heading underline on next line?
    if (i + 1 < lines.length) {
      const nextTrimmed = lines[i + 1].trim();
      const isSetextH1 = SETEXT_H1_RE.test(nextTrimmed);
      const isSetextH2 = SETEXT_H2_RE.test(nextTrimmed);
      if (
        (isSetextH1 || isSetextH2) &&
        !BLOCKQUOTE_RE.test(trimmed) &&
        !LIST_ITEM_RE.test(trimmed) &&
        !ATX_HEADING_RE.test(trimmed) &&
        !HR_RE.test(trimmed)
      ) {
        flushAll();
        const level: 1 | 2 = isSetextH1 ? 1 : 2;
        const cleaned = stripMarkdownInlineSyntax(trimmed);
        if (cleaned) {
          blocks.push({
            kind: `h${level}` as BlockKind,
            headingLevel: level,
            text: cleaned,
          });
        }
        i += 1; // Consume underline
        continue;
      }
    }

    // 5. Horizontal rule
    if (HR_RE.test(trimmed)) {
      flushAll();
      continue;
    }

    // 6. ATX heading (#..######)
    const atxMatch = trimmed.match(ATX_HEADING_RE);
    if (atxMatch) {
      flushAll();
      const level = atxMatch[1].length as 1 | 2 | 3 | 4 | 5 | 6;
      const cleaned = stripMarkdownInlineSyntax(atxMatch[2]);
      if (cleaned) {
        blocks.push({
          kind: `h${level}` as BlockKind,
          headingLevel: level,
          text: cleaned,
        });
      }
      continue;
    }

    // 7. Blockquote (> ...)
    const quoteMatch = trimmed.match(BLOCKQUOTE_RE);
    if (quoteMatch) {
      flushParagraph();
      flushListItem();
      let inner = quoteMatch[1].trim();
      while (BLOCKQUOTE_RE.test(inner)) {
        inner = inner.replace(BLOCKQUOTE_RE, '$1').trim();
      }
      if (inner.length === 0) {
        flushQuote();
      } else {
        quoteLines.push(inner);
      }
      continue;
    }

    // 8. List item (-, *, +, 1.) including GFM task lists (- [ ] / - [x])
    const listMatch = trimmed.match(LIST_ITEM_RE);
    if (listMatch) {
      flushParagraph();
      flushQuote();
      flushListItem();
      const itemBody = listMatch[1].replace(TASK_PREFIX_RE, '').trim();
      if (itemBody) {
        activeListLines = [itemBody];
      }
      continue;
    }

    // Indented continuation of active list item
    if (activeListLines && /^\s{2,}\S/.test(rawLine) && !TABLE_ROW_RE.test(trimmed)) {
      activeListLines.push(trimmed);
      continue;
    }

    // 9. Markdown tables
    if (TABLE_SEP_RE.test(trimmed)) {
      flushAll();
      continue;
    }
    if (TABLE_ROW_RE.test(trimmed)) {
      flushAll();
      const cells = trimmed
        .slice(1, -1)
        .split('|')
        .map((c) => stripMarkdownInlineSyntax(c.trim()))
        .filter((c) => c.length > 0);
      if (cells.length > 0) {
        blocks.push({ kind: 'p', text: cells.join(', ') });
      }
      continue;
    }

    // 10. Regular paragraph line
    flushQuote();
    flushListItem();
    paragraphLines.push(trimmed);
  }

  flushAll();
  assignListIndices(blocks);

  const cleanedTitle = title ? cleanSpokenText(title) : '';
  const firstHeading = blocks.find((b) => b.kind === 'h1')?.text ?? '';
  const firstAnyHeading =
    blocks.find((b) => b.headingLevel !== undefined)?.text ?? '';
  const resolvedTitle =
    cleanedTitle ||
    frontmatterTitle ||
    firstHeading ||
    firstAnyHeading ||
    'Markdown Document';

  return {
    title: resolvedTitle,
    blocks,
    isMarkdown: true,
  };
}

function getDomParserInstance(domParser?: DOMParser): DOMParser {
  if (domParser) {
    return domParser;
  }
  if (typeof globalThis.DOMParser !== 'undefined') {
    return new globalThis.DOMParser();
  }
  throw new Error('DOMParser is unavailable in the current environment.');
}

function parseHtmlWithDomParser(
  html: string,
  domParser?: DOMParser,
): Document {
  const parser = getDomParserInstance(domParser);
  const doc = parser.parseFromString(html, 'text/html');
  if (
    doc &&
    !doc.defaultView?.DOMParser &&
    typeof globalThis.DOMParser === 'undefined'
  ) {
    const ParserShim = function () {
      return parser;
    } as unknown as typeof DOMParser;
    try {
      Object.defineProperty(doc, 'defaultView', {
        value: { DOMParser: ParserShim },
        configurable: true,
      });
    } catch {
      // Ignore if document.defaultView is non-configurable
    }
  }
  return doc;
}

/**
 * Extracts semantic blocks from copied clipboard HTML (Safari, Chrome, Google Docs, Notes)
 * while preserving headings, lists, blockquotes, and pauses.
 */
export function extractFromClipboardHtml(
  html: string,
  options: {
    url?: string;
    title?: string;
    domParser?: DOMParser;
  } = {},
): {
  title: string;
  byline?: string;
  htmlLang?: string;
  blocks: RawBlock[];
} {
  const url = options.url ?? 'clipboard://html';
  const doc = parseHtmlWithDomParser(html, options.domParser);
  const htmlLang = doc.documentElement?.lang?.trim() || undefined;
  const fallbackTitle = cleanSpokenText(options.title ?? doc.title ?? '') || 'Clipboard Content';

  const workDoc = doc.cloneNode(true) as Document;
  stripBoilerplateFromRoot(workDoc);
  normalizeHeadingsForReadability(workDoc);

  const root = workDoc.body ?? workDoc.documentElement;
  let blocks = root
    ? walkSemanticBlocks(root, { mapGdocsTitleClasses: true })
    : [];

  if (blocks.length === 0 && root) {
    const textFallback = root.textContent ?? '';
    if (textFallback.trim()) {
      const md = extractFromMarkdown(textFallback, fallbackTitle);
      blocks = md.blocks;
    }
  }

  const firstH1 = blocks.find((b) => b.kind === 'h1')?.text ?? '';
  const title = cleanSpokenText(options.title ?? '') || firstH1 || cleanSpokenText(doc.title ?? '') || 'Clipboard Content';

  return {
    title,
    ...(htmlLang ? { htmlLang } : {}),
    blocks,
  };
}

/**
 * Extracts a full HTML document (fetched URL or local .html file) reusing Readability
 * and semantic block fallback.
 */
export function extractFromHtmlDocument(
  html: string,
  url: string,
  options: {
    title?: string;
    domParser?: DOMParser;
  } = {},
): {
  title: string;
  byline?: string;
  htmlLang?: string;
  blocks: RawBlock[];
} {
  const doc = parseHtmlWithDomParser(html, options.domParser);
  const article = extractWebArticle(doc, url);
  if (article.blocks.length > 0) {
    return {
      ...article,
      title:
        cleanSpokenText(options.title ?? '') ||
        article.title ||
        url,
    };
  }
  return extractFromClipboardHtml(html, {
    url,
    title: options.title,
    domParser: options.domParser,
  });
}
