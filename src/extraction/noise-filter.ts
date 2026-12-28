import type { BlockKind, RawBlock } from '../shared/types.js';

export const BOILERPLATE_SELECTOR = [
  'script',
  'style',
  'noscript',
  'template',
  'iframe',
  'svg',
  'canvas',
  'nav',
  'aside',
  'footer',
  '[role="navigation"]',
  '[role="banner"]',
  '[role="complementary"]',
  '[role="contentinfo"]',
  '[aria-hidden="true"]',
  '[hidden]',
  '.mw-editsection',
  'sup.reference',
  '.reference',
  '.noprint',
  'pre',
  '.code-block',
  '.highlight',
  '.advertisement',
  '.advert',
  '.ad-slot',
  'devsite-actions',
  'devsite-feature-tooltip',
  'devsite-bookmark',
  'devsite-llm-tools',
  'devsite-feedback',
  'devsite-thumb-rating',
].join(', ');

export const BANNER_CLASS_ID_SELECTOR = [
  '[class*="cookie"]',
  '[id*="cookie"]',
  '[class*="consent"]',
  '[id*="consent"]',
  '[class*="share"]',
  '[id*="share"]',
].join(', ');

export const PROTECTED_ANCESTOR_TAGS = new Set([
  'HTML',
  'BODY',
  'MAIN',
  'ARTICLE',
]);

export const CODE_SYNTAX_RE = /[(){}\[\];=<>]|=>|::|\/\/|https?:\/\//i;
export const FENCED_CODE_BLOCK_RE = /```[\s\S]*?```/g;
export const URL_CANDIDATE_RE =
  /(\s*)(?:\b(?:(?:https?|ftp):\/\/[^\s<>"`]+|www\.[^\s<>"`]+))/gi;

const SINGLE_CITATION_BODY = [
  '\\d{1,3}(?:\\s*[-–—,]\\s*\\d{1,3})*',
  '(?:note|nb|ref|fn)\\s*\\d{1,3}',
  'citation\\s+needed',
  'edit',
  'refs?',
  'clarification\\s+needed',
  'page\\s+needed',
  'better\\s+source\\s+needed',
  'needs\\s+update',
  'dead\\s+link',
  'dubious[^[\\]]*',
].join('|');

const SINGLE_CITATION_PART = `\\[\\s*(?:${SINGLE_CITATION_BODY})\\s*\\]`;
export const CITATION_BRACKET_RUN_RE = new RegExp(
  `${SINGLE_CITATION_PART}(?:\\s*${SINGLE_CITATION_PART})*`,
  'gi',
);

export const INLINE_BACKTICK_RE = /`([^`\n]+)`/g;

function countChar(str: string, ch: string): number {
  let count = 0;
  for (let i = 0; i < str.length; i += 1) {
    if (str[i] === ch) {
      count += 1;
    }
  }
  return count;
}

export function computeRawUrlReplacement(
  fullMatch: string,
  leadingWs: string,
): { replacement: string; trailingLength: number } {
  let core = fullMatch.slice(leadingWs.length);
  let trailing = '';

  while (core.length > 0) {
    const last = core[core.length - 1];
    if (/[.,;:!?'"\\]/.test(last)) {
      trailing = last + trailing;
      core = core.slice(0, -1);
      continue;
    }
    if (last === ')' && countChar(core, ')') > countChar(core, '(')) {
      trailing = ')' + trailing;
      core = core.slice(0, -1);
      continue;
    }
    if (last === ']' && countChar(core, ']') > countChar(core, '[')) {
      trailing = ']' + trailing;
      core = core.slice(0, -1);
      continue;
    }
    if (last === '}' && countChar(core, '}') > countChar(core, '{')) {
      trailing = '}' + trailing;
      core = core.slice(0, -1);
      continue;
    }
    break;
  }

  if (trailing.length > 0) {
    return { replacement: trailing, trailingLength: trailing.length };
  }
  return {
    replacement: leadingWs.includes('\n') ? '\n' : ' ',
    trailingLength: 0,
  };
}

function stripRawUrlsWithBalancedParens(text: string): string {
  return text.replace(URL_CANDIDATE_RE, (fullMatch: string, leadingWs: string) => {
    return computeRawUrlReplacement(fullMatch, leadingWs).replacement;
  });
}

export function isNoisyInlineCode(codeEl: Element): boolean {
  if (codeEl.closest('pre') !== null) {
    return true;
  }
  const rawContent = codeEl.textContent ?? '';
  if (/[\r\n]/.test(rawContent)) {
    return true;
  }
  const trimmed = rawContent.trim();
  if (trimmed.length === 0) {
    return true;
  }
  const className =
    typeof (codeEl as { className?: unknown }).className === 'string'
      ? (codeEl as { className: string }).className
      : codeEl.getAttribute('class') ?? '';
  if (/\b(?:language-|lang-|hljs)\b/i.test(className)) {
    return true;
  }
  if (CODE_SYNTAX_RE.test(trimmed)) {
    return true;
  }
  if (trimmed.length > 40 && !/\s/.test(trimmed)) {
    return true;
  }
  return false;
}

export function stripBoilerplateFromRoot(root: Element | Document): void {
  const elements = Array.from(root.querySelectorAll(BOILERPLATE_SELECTOR));
  for (const el of elements) {
    el.remove();
  }

  const bannerCandidates = Array.from(
    root.querySelectorAll(BANNER_CLASS_ID_SELECTOR),
  );
  for (const el of bannerCandidates) {
    if (
      PROTECTED_ANCESTOR_TAGS.has(el.tagName.toUpperCase()) ||
      el.getAttribute('role') === 'main' ||
      el.querySelector('main, article, [role="main"]') !== null
    ) {
      continue;
    }
    el.remove();
  }

  const codeElements = Array.from(root.querySelectorAll('code'));
  for (const codeEl of codeElements) {
    if (!codeEl.isConnected && !root.contains(codeEl)) {
      continue;
    }
    if (isNoisyInlineCode(codeEl)) {
      codeEl.remove();
    }
  }
}

export function cleanSpokenText(text: string): string {
  if (!text) {
    return '';
  }

  let out = text
    .replace(/\r\n?/g, '\n')
    .replace(/\u00AD/g, '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, ' ')
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2012\u2015]/g, '—')
    .replace(/\u2212/g, '-');

  // Remove markdown fenced code blocks
  out = out.replace(FENCED_CODE_BLOCK_RE, ' ');

  // Handle inline markdown backtick snippets cleanly
  out = out.replace(INLINE_BACKTICK_RE, (_match, inner: string) => {
    const trimmed = inner.trim();
    if (!trimmed) {
      return ' ';
    }
    if (CODE_SYNTAX_RE.test(trimmed) || (trimmed.length > 40 && !/\s/.test(trimmed))) {
      return ' ';
    }
    return trimmed;
  });

  // Remove raw URLs (preserving balanced parentheses inside URLs like Foo_(bar))
  out = stripRawUrlsWithBalancedParens(out);

  // Remove consecutive/adjacent citation brackets while keeping years ([2026]) & editorial notes
  out = out.replace(CITATION_BRACKET_RUN_RE, (match: string, offset: number, full: string) => {
    const before = offset > 0 ? full[offset - 1] : '';
    const afterOffset = offset + match.length;
    const after = afterOffset < full.length ? full[afterOffset] : '';
    if (/[A-Za-z0-9)\]]/.test(before) && /[A-Za-z0-9]/.test(after)) {
      return ' ';
    }
    return '';
  });

  // Normalize whitespace & clean empty delimiter artifacts left after stripping URLs/citations
  out = out
    .replace(/\s+/g, ' ')
    .replace(/\s*\(\s*\)([.,;:!?])?/g, (_m, punct: string | undefined) => punct ?? '')
    .replace(/\s*\[\s*\]([.,;:!?])?/g, (_m, punct: string | undefined) => punct ?? '')
    .replace(/ +([.,])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();

  // Strip stray leading punctuation if a sentence started solely with stripped noise
  out = out.replace(/^[.,;:]+\s*/, '').trim();

  return out;
}

export function cleanText(text: string): string {
  return cleanSpokenText(text);
}

const SEMANTIC_BLOCK_TAGS = new Set<string>([
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'P',
  'BLOCKQUOTE',
  'LI',
  'FIGCAPTION',
]);

const HEADING_LEVEL_MAP: Record<string, 1 | 2 | 3 | 4 | 5 | 6> = {
  H1: 1,
  H2: 2,
  H3: 3,
  H4: 4,
  H5: 5,
  H6: 6,
};

export const BLOCK_SEPARATOR_TAGS = new Set([
  'P',
  'DIV',
  'BR',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'LI',
  'BLOCKQUOTE',
  'FIGCAPTION',
  'TR',
]);

const EXPLICIT_HEADING_CLASS_ENTRIES: ReadonlyArray<
  readonly [string, 1 | 2 | 3 | 4 | 5 | 6]
> = [
  ['ql-display-1', 1],
  ['ql-display-large', 1],
  ['ql-display-large-emphasized', 1],
  ['ql-headline-1', 1],
  ['lesson-header__title', 1],
  ['ql-display-2', 2],
  ['ql-display-medium', 2],
  ['ql-display-medium-emphasized', 2],
  ['ql-headline-2', 2],
  ['ql-headline-large', 2],
  ['ql-headline-large-emphasized', 2],
  ['block-text__heading', 2],
  ['block-heading__title', 2],
  ['block-heading', 2],
  ['ql-display-3', 3],
  ['ql-display-small', 3],
  ['ql-display-small-emphasized', 3],
  ['ql-headline-3', 3],
  ['ql-headline-medium', 3],
  ['ql-headline-medium-emphasized', 3],
  ['ql-title-large', 3],
  ['ql-title-large-emphasized', 3],
  ['ql-subhead-1', 3],
  ['ql-subtitle-1', 3],
  ['ql-headline-4', 4],
  ['ql-headline-small', 4],
  ['ql-headline-small-emphasized', 4],
  ['ql-title-medium', 4],
  ['ql-title-medium-emphasized', 4],
  ['ql-subhead-2', 4],
  ['ql-subtitle-2', 4],
  ['ql-headline-5', 5],
  ['ql-title-small', 5],
  ['ql-title-small-emphasized', 5],
  ['ql-headline-6', 6],
];

export function readInlineAndSubblockText(
  node: Node,
  skipTagNames?: Set<string>,
  skipElements?: Set<Element>,
): string {
  if (node.nodeType === 3 /* TEXT_NODE */) {
    return node.textContent ?? '';
  }
  if (node.nodeType !== 1 /* ELEMENT_NODE */) {
    return '';
  }
  const el = node as Element;
  const tag = el.tagName.toUpperCase();
  if (skipTagNames?.has(tag) || skipElements?.has(el)) {
    return '';
  }
  if (tag === 'BR') {
    return ' ';
  }

  let acc = '';
  for (const child of Array.from(el.childNodes)) {
    const part = readInlineAndSubblockText(child, skipTagNames, skipElements);
    if (!part) {
      continue;
    }
    const isBlockChild =
      child.nodeType === 1 &&
      BLOCK_SEPARATOR_TAGS.has((child as Element).tagName.toUpperCase());
    if (isBlockChild && acc.length > 0 && !/\s$/.test(acc) && !/^\s/.test(part)) {
      acc += ' ';
    }
    acc += part;
    if (isBlockChild && !/\s$/.test(acc)) {
      acc += ' ';
    }
  }
  return acc;
}

export function inferElementHeadingLevel(
  el: Element,
): 1 | 2 | 3 | 4 | 5 | 6 | undefined {
  const tag = el.tagName.toUpperCase();
  const tagLevel = HEADING_LEVEL_MAP[tag];
  if (tagLevel !== undefined) {
    return tagLevel;
  }

  if (el.getAttribute('role')?.trim().toLowerCase() === 'heading') {
    if (el.querySelector('h1, h2, h3, h4, h5, h6') !== null) {
      return undefined;
    }
    if (el.querySelectorAll('p, li, ul, ol, table').length > 1) {
      return undefined;
    }
    const cleanedLen = cleanSpokenText(readInlineAndSubblockText(el)).length;
    if (cleanedLen < 1 || cleanedLen > 200) {
      return undefined;
    }
    const rawLevel = el.getAttribute('aria-level');
    let level = 2;
    if (rawLevel !== null && rawLevel.trim() !== '') {
      const parsed = Number.parseInt(rawLevel.trim(), 10);
      if (Number.isFinite(parsed)) {
        level = Math.max(1, Math.min(6, parsed));
      }
    }
    return level as 1 | 2 | 3 | 4 | 5 | 6;
  }

  let classLevel: 1 | 2 | 3 | 4 | 5 | 6 | undefined;
  for (const [cls, lvl] of EXPLICIT_HEADING_CLASS_ENTRIES) {
    if (el.classList.contains(cls)) {
      classLevel = lvl;
      break;
    }
  }
  if (classLevel !== undefined) {
    if (el.querySelector('h1, h2, h3, h4, h5, h6, [role="heading"]') !== null) {
      return undefined;
    }
    if (el.querySelectorAll('p, li, ul, ol, table').length > 1) {
      return undefined;
    }
    const cleanedLen = cleanSpokenText(readInlineAndSubblockText(el)).length;
    if (cleanedLen < 1 || cleanedLen > 180) {
      return undefined;
    }
    return classLevel;
  }

  return undefined;
}

function unwrapBoldLeadInNode(node: Node): Element | null {
  if (node.nodeType !== 1 /* ELEMENT_NODE */) {
    return null;
  }
  const el = node as Element;
  const tag = el.tagName.toUpperCase();
  if (tag === 'STRONG' || tag === 'B') {
    return el;
  }
  if (tag === 'SPAN') {
    const meaningful = Array.from(el.childNodes).filter((c) => {
      if (c.nodeType === 3) {
        return (c.textContent ?? '').trim().length > 0;
      }
      return c.nodeType === 1;
    });
    if (meaningful.length === 1 && meaningful[0].nodeType === 1) {
      const innerTag = (meaningful[0] as Element).tagName.toUpperCase();
      if (innerTag === 'STRONG' || innerTag === 'B') {
        return meaningful[0] as Element;
      }
    }
  }
  return null;
}

function tryExtractBoldLeadIn(
  pEl: Element,
): { heading: string; remainder: string } | null {
  const children = Array.from(pEl.childNodes);
  let idx = 0;
  while (idx < children.length) {
    const c = children[idx];
    if (c.nodeType === 3 && !(c.textContent ?? '').trim()) {
      idx += 1;
      continue;
    }
    if (c.nodeType !== 1 && c.nodeType !== 3) {
      idx += 1;
      continue;
    }
    break;
  }
  if (idx >= children.length) {
    return null;
  }

  const boldEl = unwrapBoldLeadInNode(children[idx]);
  if (!boldEl) {
    return null;
  }
  idx += 1;

  while (idx < children.length) {
    const c = children[idx];
    if (c.nodeType === 3 && !(c.textContent ?? '').trim()) {
      idx += 1;
      continue;
    }
    if (c.nodeType !== 1 && c.nodeType !== 3) {
      idx += 1;
      continue;
    }
    break;
  }

  if (
    idx >= children.length ||
    children[idx].nodeType !== 1 ||
    (children[idx] as Element).tagName.toUpperCase() !== 'BR'
  ) {
    return null;
  }

  while (idx < children.length) {
    const c = children[idx];
    if (c.nodeType === 1 && (c as Element).tagName.toUpperCase() === 'BR') {
      idx += 1;
      continue;
    }
    if (c.nodeType === 3 && !(c.textContent ?? '').trim()) {
      idx += 1;
      continue;
    }
    if (c.nodeType !== 1 && c.nodeType !== 3) {
      idx += 1;
      continue;
    }
    break;
  }

  if (idx >= children.length) {
    return null;
  }

  let remainderAcc = '';
  for (let i = idx; i < children.length; i += 1) {
    const child = children[i];
    const part = readInlineAndSubblockText(child);
    if (!part) {
      continue;
    }
    const isBlockChild =
      child.nodeType === 1 &&
      BLOCK_SEPARATOR_TAGS.has((child as Element).tagName.toUpperCase());
    if (
      isBlockChild &&
      remainderAcc.length > 0 &&
      !/\s$/.test(remainderAcc) &&
      !/^\s/.test(part)
    ) {
      remainderAcc += ' ';
    }
    remainderAcc += part;
    if (isBlockChild && !/\s$/.test(remainderAcc)) {
      remainderAcc += ' ';
    }
  }

  if (!cleanSpokenText(remainderAcc)) {
    return null;
  }

  const boldClean = cleanSpokenText(readInlineAndSubblockText(boldEl));
  const wordCount = boldClean.split(/\s+/).filter(Boolean).length;
  if (
    boldClean.length < 2 ||
    boldClean.length > 120 ||
    wordCount > 16 ||
    /[.,;]$/.test(boldClean)
  ) {
    return null;
  }

  return { heading: boldClean, remainder: remainderAcc };
}

function isAllTextInsideBold(node: Node, insideBold = false): boolean {
  if (node.nodeType === 3 /* TEXT_NODE */) {
    if ((node.textContent ?? '').trim().length > 0 && !insideBold) {
      return false;
    }
    return true;
  }
  if (node.nodeType !== 1 /* ELEMENT_NODE */) {
    return true;
  }
  const el = node as Element;
  const tag = el.tagName.toUpperCase();
  const nextInsideBold = insideBold || tag === 'STRONG' || tag === 'B';
  for (const child of Array.from(el.childNodes)) {
    if (!isAllTextInsideBold(child, nextInsideBold)) {
      return false;
    }
  }
  return true;
}

function findDirectOwnedChildHeadings(
  container: Element,
  ownerTag: 'LI' | 'BLOCKQUOTE',
): Element[] {
  const raw = Array.from(
    container.querySelectorAll('h1, h2, h3, h4, h5, h6, [role="heading"]'),
  ).filter((h) => {
    if (ownerTag === 'LI') {
      return h.closest('li, ul, ol') === container;
    }
    return h.closest('blockquote') === container;
  });

  return raw.filter(
    (h) =>
      inferElementHeadingLevel(h) !== undefined &&
      !raw.some((other) => other !== h && other.contains(h)),
  );
}

export interface WalkSemanticOptions {
  mapGdocsTitleClasses?: boolean;
}

export function walkSemanticBlocks(
  root: Element,
  options: WalkSemanticOptions = {},
): RawBlock[] {
  const blocks: RawBlock[] = [];
  const liListMap = new Map<number, Element | null>();
  const boldHeadingCandidateIndices: number[] = [];

  function emitBlock(
    kind: BlockKind,
    text: string,
    headingLevel?: 1 | 2 | 3 | 4 | 5 | 6,
    listContainer: Element | null = null,
  ): number {
    const cleaned = cleanSpokenText(text);
    if (!cleaned) {
      return -1;
    }
    const idx = blocks.length;
    const block: RawBlock = { kind, text: cleaned };
    if (headingLevel !== undefined) {
      block.headingLevel = headingLevel;
    }
    if (kind === 'li') {
      liListMap.set(idx, listContainer);
    }
    blocks.push(block);
    return idx;
  }

  function visit(node: Element): void {
    const tag = node.tagName.toUpperCase();

    if (options.mapGdocsTitleClasses && tag === 'P') {
      if (node.classList.contains('title')) {
        emitBlock('h1', readInlineAndSubblockText(node), 1);
        return;
      }
      if (node.classList.contains('subtitle')) {
        emitBlock('h2', readInlineAndSubblockText(node), 2);
        return;
      }
    }

    const inferredHeadingLevel = inferElementHeadingLevel(node);
    if (inferredHeadingLevel !== undefined) {
      const kind = `h${inferredHeadingLevel}` as BlockKind;
      emitBlock(kind, readInlineAndSubblockText(node), inferredHeadingLevel);
      return;
    }

    if (SEMANTIC_BLOCK_TAGS.has(tag)) {
      if (tag === 'LI') {
        const listContainer = node.parentElement?.closest('ul, ol') ?? node.parentElement;
        const childHeadings = findDirectOwnedChildHeadings(node, 'LI');
        if (childHeadings.length > 0) {
          const skipSet = new Set(['UL', 'OL']);
          const skipElSet = new Set<Element>(childHeadings);
          const remainingRaw = readInlineAndSubblockText(node, skipSet, skipElSet);
          if (cleanSpokenText(remainingRaw)) {
            for (const chHeading of childHeadings) {
              const lvl = inferElementHeadingLevel(chHeading);
              if (lvl !== undefined) {
                emitBlock(
                  `h${lvl}` as BlockKind,
                  readInlineAndSubblockText(chHeading),
                  lvl,
                );
              }
            }
            emitBlock('li', remainingRaw, undefined, listContainer);
            const nestedLists = Array.from(node.querySelectorAll('ul, ol')).filter(
              (listEl) => listEl.parentElement?.closest('ul, ol, li') === node,
            );
            for (const nestedList of nestedLists) {
              visit(nestedList);
            }
            return;
          }
        }

        const ownText = readInlineAndSubblockText(node, new Set(['UL', 'OL']));
        emitBlock('li', ownText, undefined, listContainer);
        // Visit any nested UL/OL lists inside this LI at arbitrary wrapper depth
        // without revisiting <p> or nested lists owned by child <li> items
        const nestedLists = Array.from(node.querySelectorAll('ul, ol')).filter(
          (listEl) => listEl.parentElement?.closest('ul, ol, li') === node,
        );
        for (const nestedList of nestedLists) {
          visit(nestedList);
        }
        return;
      }

      if (tag === 'BLOCKQUOTE') {
        const childHeadings = findDirectOwnedChildHeadings(node, 'BLOCKQUOTE');
        if (childHeadings.length > 0) {
          const skipElSet = new Set<Element>(childHeadings);
          const remainingRaw = readInlineAndSubblockText(node, undefined, skipElSet);
          if (cleanSpokenText(remainingRaw)) {
            for (const chHeading of childHeadings) {
              const lvl = inferElementHeadingLevel(chHeading);
              if (lvl !== undefined) {
                emitBlock(
                  `h${lvl}` as BlockKind,
                  readInlineAndSubblockText(chHeading),
                  lvl,
                );
              }
            }
            emitBlock('blockquote', remainingRaw);
            return;
          }
        }

        const text = readInlineAndSubblockText(node);
        emitBlock('blockquote', text);
        return;
      }

      if (tag === 'FIGCAPTION') {
        const text = readInlineAndSubblockText(node);
        emitBlock('figcaption', text);
        return;
      }

      if (tag === 'P') {
        const boldLeadIn = tryExtractBoldLeadIn(node);
        if (boldLeadIn) {
          emitBlock('h3', boldLeadIn.heading, 3);
          emitBlock('p', boldLeadIn.remainder);
          return;
        }

        const rawText = readInlineAndSubblockText(node);
        const idx = emitBlock('p', rawText);
        if (idx !== -1 && isAllTextInsideBold(node)) {
          const cleaned = blocks[idx].text;
          const wordCount = cleaned.split(/\s+/).filter(Boolean).length;
          if (
            cleaned.length >= 2 &&
            cleaned.length <= 100 &&
            wordCount <= 14 &&
            !/[.,;]$/.test(cleaned)
          ) {
            boldHeadingCandidateIndices.push(idx);
          }
        }
        return;
      }
    }

    for (const child of Array.from(node.children)) {
      visit(child);
    }
  }

  visit(root);

  for (const idx of boldHeadingCandidateIndices) {
    const hasSubsequentBody = blocks.some(
      (b, i) =>
        i > idx && (b.kind === 'p' || b.kind === 'li' || b.kind === 'blockquote'),
    );
    if (hasSubsequentBody) {
      blocks[idx] = {
        ...blocks[idx],
        kind: 'h3',
        headingLevel: 3,
      };
    }
  }

  assignListIndices(blocks, liListMap);
  return blocks;
}

export function assignListIndices(
  blocks: RawBlock[],
  liListMap?: Map<number, Element | null>,
): void {
  let currentIndex = 0;
  let prevListContainer: Element | null | undefined;

  for (let i = 0; i < blocks.length; i += 1) {
    const blk = blocks[i];
    if (blk.kind !== 'li') {
      currentIndex = 0;
      prevListContainer = undefined;
      continue;
    }

    const container = liListMap?.get(i) ?? null;
    const prevWasLi = i > 0 && blocks[i - 1].kind === 'li';
    const sameList =
      prevWasLi && (liListMap === undefined || container === prevListContainer);

    currentIndex = sameList ? currentIndex + 1 : 1;
    blk.listIndex = currentIndex;
    prevListContainer = container;

    const nextIsLi = i + 1 < blocks.length && blocks[i + 1].kind === 'li';
    const nextContainer = liListMap?.get(i + 1) ?? null;
    const nextSameList =
      nextIsLi && (liListMap === undefined || nextContainer === container);
    if (!nextSameList) {
      blk.isListEnd = true;
    } else {
      delete blk.isListEnd;
    }
  }
}
