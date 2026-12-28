import {
  BANNER_CLASS_ID_SELECTOR,
  BLOCK_SEPARATOR_TAGS,
  BOILERPLATE_SELECTOR,
  CITATION_BRACKET_RUN_RE,
  CODE_SYNTAX_RE,
  FENCED_CODE_BLOCK_RE,
  INLINE_BACKTICK_RE,
  PROTECTED_ANCESTOR_TAGS,
  URL_CANDIDATE_RE,
  cleanSpokenText,
  computeRawUrlReplacement,
  inferElementHeadingLevel,
  isNoisyInlineCode,
} from '../extraction/noise-filter.js';
import {
  PAGE_HIGHLIGHT_BLOCK_NAME,
  PAGE_HIGHLIGHT_CHUNK_NAME,
  PAGE_HIGHLIGHT_CSS,
} from '../shared/constants.js';
import type { BlockKind, RawBlock, RuntimeMessage } from '../shared/types.js';

export interface HighlightLike {
  priority?: number;
  add?(range: AbstractRange): void;
}

export interface HighlightRegistryLike {
  set(name: string, highlight: HighlightLike): void;
  delete(name: string): boolean;
  get?(name: string): HighlightLike | undefined;
}

export interface PageHighlighterOptions {
  doc?: Document;
  win?: Window;
  highlightCtor?: new (...ranges: Range[]) => HighlightLike;
  highlights?: HighlightRegistryLike | null;
}

export type HighlightChunkCommand = Extract<
  RuntimeMessage,
  { target: 'content'; type: 'CR_HIGHLIGHT_CHUNK' }
>;

interface DomCharPos {
  node: Text;
  offset: number;
}

interface IndexedDomText {
  cleanText: string;
  cleanPosMap: Array<DomCharPos | null>;
  alnumText: string;
  alnumToCleanIdx: number[];
  fullRange: Range | null;
  fullRanges: Range[];
}

interface CandidateElement {
  element: Element;
  tagKind: string;
  indexed: IndexedDomText;
}

interface MatchedBlockEntry {
  element: Element;
  indexed: IndexedDomText;
}

interface SelectionEndpointSnapshot {
  startContainer: Node;
  startOffset: number;
  endContainer: Node;
  endOffset: number;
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

function isBannerExcludedElement(el: Element): boolean {
  if (!el.matches(BANNER_CLASS_ID_SELECTOR)) {
    return false;
  }
  const tag = el.tagName.toUpperCase();
  if (
    PROTECTED_ANCESTOR_TAGS.has(tag) ||
    el.getAttribute('role') === 'main' ||
    el.querySelector('main, article, [role="main"]') !== null
  ) {
    return false;
  }
  return true;
}

function shouldSkipSubtree(el: Element): boolean {
  if (el.matches(BOILERPLATE_SELECTOR)) {
    return true;
  }
  if (isBannerExcludedElement(el)) {
    return true;
  }
  if (el.tagName.toUpperCase() === 'CODE' && isNoisyInlineCode(el)) {
    return true;
  }
  return false;
}

function getNodeRoot(node: Node): Node {
  if (typeof node.getRootNode === 'function') {
    return node.getRootNode();
  }
  return node.ownerDocument ?? node;
}

function getComposedParentElement(el: Element): Element | null {
  const slotted = (el as Element & { assignedSlot?: HTMLSlotElement | null })
    .assignedSlot;
  if (slotted) {
    return slotted;
  }
  if (el.parentElement) {
    return el.parentElement;
  }
  const parent = el.parentNode;
  if (parent && parent.nodeType === 11 && 'host' in parent) {
    return (parent as ShadowRoot).host ?? null;
  }
  return null;
}

function hasSkippedAncestor(node: Node, boundary?: Node | null): boolean {
  let cur: Element | null =
    node.nodeType === 1 ? (node as Element) : node.parentElement;
  const visited = new Set<Element>();
  while (cur && cur !== boundary && !visited.has(cur)) {
    visited.add(cur);
    if (shouldSkipSubtree(cur)) {
      return true;
    }
    cur = getComposedParentElement(cur);
  }
  return false;
}

function toAlnum(text: string): string {
  let out = '';
  for (const ch of text.toLowerCase()) {
    if (/[\p{L}\p{N}]/u.test(ch)) {
      out += ch;
    }
  }
  return out;
}

function normalizeRawCharsWithPos(
  rawChars: string[],
  rawPosMap: Array<DomCharPos | null>,
): { chars: string[]; posMap: Array<DomCharPos | null> } {
  const chars: string[] = [];
  const posMap: Array<DomCharPos | null> = [];

  for (let i = 0; i < rawChars.length; i += 1) {
    const ch = rawChars[i];
    const pos = rawPosMap[i] ?? null;

    if (ch === '\r') {
      if (rawChars[i + 1] === '\n') {
        continue;
      }
      chars.push('\n');
      posMap.push(pos);
      continue;
    }
    if (ch === '\u00AD' || /[\u200B-\u200D\uFEFF]/.test(ch)) {
      continue;
    }
    if (/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/.test(ch)) {
      chars.push(' ');
      posMap.push(pos);
      continue;
    }
    if (/[\u2018\u2019\u201A\u201B]/.test(ch)) {
      chars.push("'");
      posMap.push(pos);
      continue;
    }
    if (/[\u201C\u201D\u201E\u201F]/.test(ch)) {
      chars.push('"');
      posMap.push(pos);
      continue;
    }
    if (/[\u2012\u2015]/.test(ch)) {
      chars.push('—');
      posMap.push(pos);
      continue;
    }
    if (ch === '\u2212') {
      chars.push('-');
      posMap.push(pos);
      continue;
    }
    chars.push(ch);
    posMap.push(pos);
  }

  return { chars, posMap };
}

interface ReplacementSlice {
  chars: string[];
  posMap: Array<DomCharPos | null>;
}

function applyRegexWithPosMap(
  chars: string[],
  posMap: Array<DomCharPos | null>,
  regex: RegExp,
  replacer: (
    match: RegExpExecArray,
    fullText: string,
    srcChars: string[],
    srcPosMap: Array<DomCharPos | null>,
  ) => ReplacementSlice,
): { chars: string[]; posMap: Array<DomCharPos | null> } {
  const fullText = chars.join('');
  const globalRegex = new RegExp(
    regex.source,
    regex.flags.includes('g') ? regex.flags : `${regex.flags}g`,
  );

  const outChars: string[] = [];
  const outPosMap: Array<DomCharPos | null> = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = globalRegex.exec(fullText)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    for (let i = lastIndex; i < start; i += 1) {
      outChars.push(chars[i]);
      outPosMap.push(posMap[i]);
    }

    const rep = replacer(match, fullText, chars, posMap);
    for (let i = 0; i < rep.chars.length; i += 1) {
      outChars.push(rep.chars[i]);
      outPosMap.push(rep.posMap[i] ?? null);
    }

    lastIndex = end;
    if (match[0].length === 0) {
      globalRegex.lastIndex += 1;
    }
  }

  for (let i = lastIndex; i < chars.length; i += 1) {
    outChars.push(chars[i]);
    outPosMap.push(posMap[i]);
  }

  return { chars: outChars, posMap: outPosMap };
}

function collapseWhitespaceWithPosMap(
  chars: string[],
  posMap: Array<DomCharPos | null>,
): { chars: string[]; posMap: Array<DomCharPos | null> } {
  const outChars: string[] = [];
  const outPosMap: Array<DomCharPos | null> = [];
  let inWs = false;

  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i];
    if (/\s/.test(ch)) {
      if (!inWs) {
        outChars.push(' ');
        outPosMap.push(posMap[i] ?? null);
        inWs = true;
      } else if (outPosMap[outPosMap.length - 1] === null && posMap[i]) {
        outPosMap[outPosMap.length - 1] = posMap[i];
      }
    } else {
      outChars.push(ch);
      outPosMap.push(posMap[i] ?? null);
      inWs = false;
    }
  }

  return { chars: outChars, posMap: outPosMap };
}

function trimWithPosMap(
  chars: string[],
  posMap: Array<DomCharPos | null>,
): { chars: string[]; posMap: Array<DomCharPos | null> } {
  let start = 0;
  let end = chars.length;
  while (start < end && /\s/.test(chars[start])) {
    start += 1;
  }
  while (end > start && /\s/.test(chars[end - 1])) {
    end -= 1;
  }
  return {
    chars: chars.slice(start, end),
    posMap: posMap.slice(start, end),
  };
}

function buildRangeFromBounds(
  doc: Document,
  startPos: DomCharPos | null,
  endPos: DomCharPos | null,
): Range | null {
  if (!startPos || !endPos) {
    return null;
  }
  if (!startPos.node.isConnected || !endPos.node.isConnected) {
    return null;
  }
  const startMax = startPos.node.data.length;
  const endMax = endPos.node.data.length;
  const safeStart = Math.max(0, Math.min(startMax, startPos.offset));
  const safeEnd = Math.max(0, Math.min(endMax, endPos.offset + 1));

  try {
    const range = doc.createRange();
    range.setStart(startPos.node, safeStart);
    range.setEnd(endPos.node, safeEnd);
    return range.collapsed ? null : range;
  } catch {
    return null;
  }
}

function buildRangesFromPosSlice(
  doc: Document,
  posMap: Array<DomCharPos | null>,
  startIdx: number,
  endIdx: number,
): Range[] {
  const clampedStart = Math.max(0, startIdx);
  const clampedEnd = Math.min(posMap.length, endIdx);
  if (clampedEnd <= clampedStart) {
    return [];
  }

  const ranges: Range[] = [];
  let currentRoot: Node | null = null;
  let groupFirst: DomCharPos | null = null;
  let groupLast: DomCharPos | null = null;

  const flushGroup = (): void => {
    if (groupFirst && groupLast) {
      const r = buildRangeFromBounds(doc, groupFirst, groupLast);
      if (r) {
        ranges.push(r);
      }
    }
    currentRoot = null;
    groupFirst = null;
    groupLast = null;
  };

  for (let i = clampedStart; i < clampedEnd; i += 1) {
    const pos = posMap[i];
    if (!pos) {
      continue;
    }
    const root = getNodeRoot(pos.node);
    const canExtend =
      currentRoot !== null &&
      currentRoot === root &&
      groupLast !== null &&
      ((pos.node === groupLast.node && pos.offset >= groupLast.offset) ||
        (groupLast.node.compareDocumentPosition(pos.node) & 4 /* DOCUMENT_POSITION_FOLLOWING */) !== 0);
    if (currentRoot === null) {
      currentRoot = root;
      groupFirst = pos;
      groupLast = pos;
    } else if (canExtend) {
      groupLast = pos;
    } else {
      flushGroup();
      currentRoot = root;
      groupFirst = pos;
      groupLast = pos;
    }
  }

  flushGroup();
  return ranges;
}

function buildIndexedText(
  doc: Document,
  rawChars: string[],
  rawPosMap: Array<DomCharPos | null>,
): IndexedDomText {
  let state = normalizeRawCharsWithPos(rawChars, rawPosMap);

  // 1. Fenced code blocks
  state = applyRegexWithPosMap(
    state.chars,
    state.posMap,
    FENCED_CODE_BLOCK_RE,
    () => ({ chars: [' '], posMap: [null] }),
  );

  // 2. Inline backtick code
  state = applyRegexWithPosMap(
    state.chars,
    state.posMap,
    INLINE_BACKTICK_RE,
    (match, _full, srcChars, srcPosMap) => {
      const innerStart = match.index + 1;
      const innerEnd = match.index + match[0].length - 1;
      const inner = match[1] ?? '';
      const trimmed = inner.trim();
      if (
        !trimmed ||
        CODE_SYNTAX_RE.test(trimmed) ||
        (trimmed.length > 40 && !/\s/.test(trimmed))
      ) {
        return { chars: [' '], posMap: [null] };
      }
      const leadWs = inner.length - inner.trimStart().length;
      const sliceStart = innerStart + leadWs;
      const sliceEnd = sliceStart + trimmed.length;
      return {
        chars: srcChars.slice(sliceStart, Math.min(sliceEnd, innerEnd)),
        posMap: srcPosMap.slice(sliceStart, Math.min(sliceEnd, innerEnd)),
      };
    },
  );

  // 3. Raw URLs (preserving balanced trailing punctuation)
  state = applyRegexWithPosMap(
    state.chars,
    state.posMap,
    URL_CANDIDATE_RE,
    (match, _full, srcChars, srcPosMap) => {
      const fullMatch = match[0];
      const leadingWs = match[1] ?? '';
      const { replacement, trailingLength } = computeRawUrlReplacement(
        fullMatch,
        leadingWs,
      );
      if (trailingLength > 0) {
        const end = match.index + fullMatch.length;
        const start = end - trailingLength;
        return {
          chars: srcChars.slice(start, end),
          posMap: srcPosMap.slice(start, end),
        };
      }
      return { chars: [replacement], posMap: [null] };
    },
  );

  // 4. Citation brackets
  state = applyRegexWithPosMap(
    state.chars,
    state.posMap,
    CITATION_BRACKET_RUN_RE,
    (match, fullText) => {
      const before = match.index > 0 ? fullText[match.index - 1] : '';
      const afterOffset = match.index + match[0].length;
      const after = afterOffset < fullText.length ? fullText[afterOffset] : '';
      if (/[A-Za-z0-9)\]]/.test(before) && /[A-Za-z0-9]/.test(after)) {
        return { chars: [' '], posMap: [null] };
      }
      return { chars: [], posMap: [] };
    },
  );

  // 5. Collapse whitespace + empty delimiters + space before [.,]
  state = collapseWhitespaceWithPosMap(state.chars, state.posMap);

  state = applyRegexWithPosMap(
    state.chars,
    state.posMap,
    /\s*\(\s*\)([.,;:!?])?/g,
    (match, _full, srcChars, srcPosMap) => {
      if (match[1]) {
        const idx = match.index + match[0].length - 1;
        return { chars: [srcChars[idx]], posMap: [srcPosMap[idx]] };
      }
      return { chars: [], posMap: [] };
    },
  );

  state = applyRegexWithPosMap(
    state.chars,
    state.posMap,
    /\s*\[\s*\]([.,;:!?])?/g,
    (match, _full, srcChars, srcPosMap) => {
      if (match[1]) {
        const idx = match.index + match[0].length - 1;
        return { chars: [srcChars[idx]], posMap: [srcPosMap[idx]] };
      }
      return { chars: [], posMap: [] };
    },
  );

  state = applyRegexWithPosMap(
    state.chars,
    state.posMap,
    / +([.,])/g,
    (match, _full, srcChars, srcPosMap) => {
      const idx = match.index + match[0].length - 1;
      return { chars: [srcChars[idx]], posMap: [srcPosMap[idx]] };
    },
  );

  state = collapseWhitespaceWithPosMap(state.chars, state.posMap);
  state = trimWithPosMap(state.chars, state.posMap);

  state = applyRegexWithPosMap(
    state.chars,
    state.posMap,
    /^[.,;:]+\s*/g,
    () => ({ chars: [], posMap: [] }),
  );
  state = trimWithPosMap(state.chars, state.posMap);

  const cleanText = state.chars.join('');
  const cleanPosMap = state.posMap;

  let alnumText = '';
  const alnumToCleanIdx: number[] = [];
  for (let i = 0; i < state.chars.length; i += 1) {
    const ch = state.chars[i].toLowerCase();
    if (/[\p{L}\p{N}]/u.test(ch)) {
      alnumText += ch;
      alnumToCleanIdx.push(i);
    }
  }

  const fullRanges = buildRangesFromPosSlice(doc, cleanPosMap, 0, cleanPosMap.length);

  return {
    cleanText,
    cleanPosMap,
    alnumText,
    alnumToCleanIdx,
    fullRange: fullRanges[0] ?? null,
    fullRanges,
  };
}

function getComposedChildNodesForChars(el: Element): Node[] {
  if (el.shadowRoot) {
    return Array.from(el.shadowRoot.childNodes);
  }
  if (
    el.tagName.toUpperCase() === 'SLOT' &&
    typeof (el as HTMLSlotElement).assignedNodes === 'function'
  ) {
    const assigned = (el as HTMLSlotElement).assignedNodes({ flatten: true });
    if (assigned.length > 0) {
      return assigned;
    }
  }
  return Array.from(el.childNodes);
}

function collectElementChars(
  node: Node,
  rawChars: string[],
  rawPosMap: Array<DomCharPos | null>,
  skipTagNames?: Set<string>,
  skipElements?: Set<Element>,
): void {
  if (node.nodeType === 3 /* TEXT_NODE */) {
    const textNode = node as Text;
    const data = textNode.data;
    for (let i = 0; i < data.length; i += 1) {
      rawChars.push(data[i]);
      rawPosMap.push({ node: textNode, offset: i });
    }
    return;
  }

  if (node.nodeType !== 1 /* ELEMENT_NODE */) {
    return;
  }

  const el = node as Element;
  const tag = el.tagName.toUpperCase();
  if (
    skipTagNames?.has(tag) ||
    skipElements?.has(el) ||
    shouldSkipSubtree(el)
  ) {
    return;
  }
  if (tag === 'BR') {
    rawChars.push(' ');
    rawPosMap.push(null);
    return;
  }

  for (const child of getComposedChildNodesForChars(el)) {
    const isBlockChild =
      child.nodeType === 1 &&
      BLOCK_SEPARATOR_TAGS.has((child as Element).tagName.toUpperCase());
    if (
      isBlockChild &&
      rawChars.length > 0 &&
      !/\s/.test(rawChars[rawChars.length - 1])
    ) {
      rawChars.push(' ');
      rawPosMap.push(null);
    }

    collectElementChars(child, rawChars, rawPosMap, skipTagNames, skipElements);

    if (
      isBlockChild &&
      rawChars.length > 0 &&
      !/\s/.test(rawChars[rawChars.length - 1])
    ) {
      rawChars.push(' ');
      rawPosMap.push(null);
    }
  }
}

export function indexElementText(
  doc: Document,
  el: Element,
  options?: { skipNestedLists?: boolean; skipElements?: Set<Element> },
): IndexedDomText {
  const rawChars: string[] = [];
  const rawPosMap: Array<DomCharPos | null> = [];
  const skipTagNames = options?.skipNestedLists
    ? new Set(['UL', 'OL'])
    : undefined;
  const skipElements = options?.skipElements;

  for (const child of getComposedChildNodesForChars(el)) {
    const isBlockChild =
      child.nodeType === 1 &&
      BLOCK_SEPARATOR_TAGS.has((child as Element).tagName.toUpperCase());
    if (
      isBlockChild &&
      rawChars.length > 0 &&
      !/\s/.test(rawChars[rawChars.length - 1])
    ) {
      rawChars.push(' ');
      rawPosMap.push(null);
    }
    collectElementChars(child, rawChars, rawPosMap, skipTagNames, skipElements);
    if (
      isBlockChild &&
      rawChars.length > 0 &&
      !/\s/.test(rawChars[rawChars.length - 1])
    ) {
      rawChars.push(' ');
      rawPosMap.push(null);
    }
  }

  return buildIndexedText(doc, rawChars, rawPosMap);
}

function isNodeAfterOrAt(node: Node, ref: Node): boolean {
  if (node === ref) return true;
  if (getNodeRoot(node) !== getNodeRoot(ref)) return true;
  const pos = ref.compareDocumentPosition(node);
  return (pos & 4 /* DOCUMENT_POSITION_FOLLOWING */) !== 0;
}

function hasSlotOrShadowInSubtree(root: Node): boolean {
  if (root.nodeType === 1) {
    const el = root as Element;
    if (el.shadowRoot || el.tagName.toUpperCase() === 'SLOT') {
      return true;
    }
  }
  if ('querySelector' in root && typeof (root as Element).querySelector === 'function') {
    const container = root as Element | ShadowRoot;
    if (container.querySelector('slot') !== null) {
      return true;
    }
    for (const desc of Array.from(container.querySelectorAll('*'))) {
      if (desc.shadowRoot) {
        return true;
      }
    }
  }
  return false;
}

function collectComposedRangeChars(
  walkRoot: Node,
  range: Range,
  rawChars: string[],
  rawPosMap: Array<DomCharPos | null>,
): void {
  let started = false;
  let finished = false;
  let lastBlockEl: Element | null = null;

  const blockClosest = (textNode: Text): Element | null =>
    textNode.parentElement?.closest(
      'h1, h2, h3, h4, h5, h6, p, blockquote, li, figcaption, div, section, article',
    ) ?? null;

  const appendTextSlice = (textNode: Text, startOff: number, endOff: number): void => {
    if (endOff <= startOff || hasSkippedAncestor(textNode)) {
      return;
    }
    const curBlock = blockClosest(textNode);
    if (
      rawChars.length > 0 &&
      !/\s/.test(rawChars[rawChars.length - 1]) &&
      rawPosMap[rawPosMap.length - 1] !== null
    ) {
      const prevNode = rawPosMap[rawPosMap.length - 1]!.node;
      if (
        prevNode !== textNode &&
        prevNode.parentElement !== textNode.parentElement &&
        lastBlockEl !== curBlock
      ) {
        rawChars.push(' ');
        rawPosMap.push(null);
      }
    }
    lastBlockEl = curBlock;
    for (let i = startOff; i < endOff; i += 1) {
      rawChars.push(textNode.data[i]);
      rawPosMap.push({ node: textNode, offset: i });
    }
  };

  const visit = (node: Node): void => {
    if (finished) {
      return;
    }
    if (node.nodeType === 1 /* ELEMENT_NODE */) {
      const el = node as Element;
      const tag = el.tagName.toUpperCase();
      if (tag === 'HEAD' || shouldSkipSubtree(el)) {
        if (node === range.endContainer) {
          finished = true;
        }
        return;
      }
      if (tag === 'BR') {
        if (started && rawChars.length > 0 && !/\s/.test(rawChars[rawChars.length - 1])) {
          rawChars.push(' ');
          rawPosMap.push(null);
        }
        if (node === range.endContainer) {
          finished = true;
        }
        return;
      }
    }

    if (node.nodeType === 3 /* TEXT_NODE */) {
      const textNode = node as Text;
      const len = textNode.data.length;
      if (node === range.startContainer && node === range.endContainer) {
        started = true;
        finished = true;
        appendTextSlice(
          textNode,
          Math.max(0, Math.min(len, range.startOffset)),
          Math.max(0, Math.min(len, range.endOffset)),
        );
        return;
      }
      if (node === range.startContainer) {
        started = true;
        appendTextSlice(textNode, Math.max(0, Math.min(len, range.startOffset)), len);
        return;
      }
      if (node === range.endContainer) {
        if (started) {
          appendTextSlice(textNode, 0, Math.max(0, Math.min(len, range.endOffset)));
        }
        finished = true;
        return;
      }
      if (started) {
        appendTextSlice(textNode, 0, len);
      }
      return;
    }

    if (node.nodeType === 1 /* ELEMENT_NODE */) {
      const el = node as Element;
      if (el.shadowRoot) {
        if (node === range.startContainer && range.startOffset === 0) {
          started = true;
        }
        visit(el.shadowRoot);
        if (node === range.endContainer) {
          finished = true;
        }
        return;
      }
    }

    const children =
      node.nodeType === 1
        ? getComposedChildNodesForChars(node as Element)
        : Array.from(node.childNodes);
    const isStartNode = node === range.startContainer;
    const isEndNode = node === range.endContainer;
    const startIdx = isStartNode ? range.startOffset : 0;
    const endIdx = isEndNode ? range.endOffset : children.length;

    if (isStartNode && startIdx === 0) {
      started = true;
    }
    for (let i = 0; i < children.length; i += 1) {
      if (isEndNode && i >= endIdx) {
        finished = true;
        return;
      }
      if (isStartNode && i < startIdx) {
        continue;
      }
      if (isStartNode && i === startIdx) {
        started = true;
      }
      visit(children[i]);
      if (finished) {
        return;
      }
    }
    if (isStartNode && startIdx >= children.length) {
      started = true;
    }
    if (isEndNode) {
      finished = true;
    }
  };

  visit(walkRoot);
}

function collectRangeChars(
  doc: Document,
  range: Range,
  rawChars: string[],
  rawPosMap: Array<DomCharPos | null>,
): void {
  const common = range.commonAncestorContainer;
  if (common.nodeType === 3 /* TEXT_NODE */) {
    const textNode = common as Text;
    if (hasSkippedAncestor(textNode)) {
      return;
    }
    const startOff = Math.max(0, range.startOffset);
    const endOff = Math.min(textNode.data.length, range.endOffset);
    for (let i = startOff; i < endOff; i += 1) {
      rawChars.push(textNode.data[i]);
      rawPosMap.push({ node: textNode, offset: i });
    }
    return;
  }

  const startRoot = getNodeRoot(range.startContainer);
  const endRoot = getNodeRoot(range.endContainer);

  if (startRoot !== endRoot) {
    const docRoot = doc.documentElement ?? doc.body;
    if (docRoot) {
      collectComposedRangeChars(docRoot, range, rawChars, rawPosMap);
    }
    return;
  }

  const root =
    common.nodeType === 1 || common.nodeType === 11
      ? common
      : doc.body ?? doc.documentElement;
  if (!root) {
    return;
  }

  if (hasSlotOrShadowInSubtree(root)) {
    collectComposedRangeChars(root, range, rawChars, rawPosMap);
    return;
  }

  const walker = doc.createTreeWalker(root, 4 /* NodeFilter.SHOW_TEXT */);
  let current: Node | null = walker.nextNode();
  while (current) {
    const textNode = current as Text;
    let intersects = false;
    try {
      intersects = range.intersectsNode(textNode);
    } catch {
      intersects = false;
    }

    if (intersects && !hasSkippedAncestor(textNode)) {
      const startOff =
        textNode === range.startContainer ? Math.max(0, range.startOffset) : 0;
      const endOff =
        textNode === range.endContainer
          ? Math.min(textNode.data.length, range.endOffset)
          : textNode.data.length;

      if (endOff > startOff) {
        if (
          rawChars.length > 0 &&
          !/\s/.test(rawChars[rawChars.length - 1]) &&
          rawPosMap[rawPosMap.length - 1] !== null
        ) {
          const prevNode = rawPosMap[rawPosMap.length - 1]!.node;
          if (
            prevNode !== textNode &&
            isNodeAfterOrAt(textNode, prevNode) &&
            prevNode.parentElement !== textNode.parentElement
          ) {
            const prevBlock = prevNode.parentElement?.closest(
              'h1, h2, h3, h4, h5, h6, p, blockquote, li, figcaption, div, section, article',
            );
            const curBlock = textNode.parentElement?.closest(
              'h1, h2, h3, h4, h5, h6, p, blockquote, li, figcaption, div, section, article',
            );
            if (prevBlock !== curBlock) {
              rawChars.push(' ');
              rawPosMap.push(null);
            }
          }
        }

        for (let i = startOff; i < endOff; i += 1) {
          rawChars.push(textNode.data[i]);
          rawPosMap.push({ node: textNode, offset: i });
        }
      }
    }

    current = walker.nextNode();
  }
}

function indexRangesText(doc: Document, ranges: Range[]): IndexedDomText {
  const rawChars: string[] = [];
  const rawPosMap: Array<DomCharPos | null> = [];

  for (let i = 0; i < ranges.length; i += 1) {
    if (i > 0 && rawChars.length > 0 && !/\s/.test(rawChars[rawChars.length - 1])) {
      rawChars.push(' ');
      rawPosMap.push(null);
    }
    collectRangeChars(doc, ranges[i], rawChars, rawPosMap);
  }

  return buildIndexedText(doc, rawChars, rawPosMap);
}

const HEADING_KINDS = new Set<string>(['h1', 'h2', 'h3', 'h4', 'h5', 'h6']);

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

function getComposedChildElements(el: Element): Element[] {
  if (el.shadowRoot) {
    return Array.from(el.shadowRoot.children);
  }
  if (
    el.tagName.toUpperCase() === 'SLOT' &&
    typeof (el as HTMLSlotElement).assignedNodes === 'function'
  ) {
    const assigned = (el as HTMLSlotElement).assignedNodes({ flatten: true });
    if (assigned.length > 0) {
      return assigned.filter((n): n is Element => n.nodeType === 1);
    }
  }
  return Array.from(el.children);
}

function inferCandidateHeadingLevel(
  doc: Document,
  el: Element,
): 1 | 2 | 3 | 4 | 5 | 6 | undefined {
  const direct = inferElementHeadingLevel(el);
  if (direct !== undefined) {
    return direct;
  }
  if (
    el.getAttribute('role')?.trim().toLowerCase() === 'heading' &&
    (el.shadowRoot !== null || el.querySelector('slot') !== null)
  ) {
    if (el.querySelector('h1, h2, h3, h4, h5, h6') !== null) {
      return undefined;
    }
    if (el.querySelectorAll('p, li, ul, ol, table').length > 1) {
      return undefined;
    }
    const indexed = indexElementText(doc, el);
    if (indexed.cleanText.length < 1 || indexed.cleanText.length > 200) {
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
  return undefined;
}

function collectSemanticCandidateElements(doc: Document): CandidateElement[] {
  const root = doc.body ?? doc.documentElement;
  if (!root) {
    return [];
  }

  const candidates: CandidateElement[] = [];
  const visited = new Set<Element>();

  function visit(node: Element): void {
    if (visited.has(node) || shouldSkipSubtree(node)) {
      return;
    }
    visited.add(node);

    const inferredHeadingLevel = inferCandidateHeadingLevel(doc, node);
    if (inferredHeadingLevel !== undefined) {
      const indexed = indexElementText(doc, node);
      if (indexed.alnumText.length > 0) {
        candidates.push({
          element: node,
          tagKind: `h${inferredHeadingLevel}`,
          indexed,
        });
      }
      return;
    }

    const tag = node.tagName.toUpperCase();
    if (SEMANTIC_BLOCK_TAGS.has(tag)) {
      const isLi = tag === 'LI';
      if (isLi || tag === 'BLOCKQUOTE') {
        const childHeadings = findDirectOwnedChildHeadings(
          node,
          isLi ? 'LI' : 'BLOCKQUOTE',
        );
        if (childHeadings.length > 0) {
          const remainingIndexed = indexElementText(doc, node, {
            skipNestedLists: isLi,
            skipElements: new Set(childHeadings),
          });
          if (remainingIndexed.alnumText.length > 0) {
            for (const chHeading of childHeadings) {
              const lvl = inferElementHeadingLevel(chHeading);
              if (lvl !== undefined) {
                const hIndexed = indexElementText(doc, chHeading);
                if (hIndexed.alnumText.length > 0) {
                  candidates.push({
                    element: chHeading,
                    tagKind: `h${lvl}`,
                    indexed: hIndexed,
                  });
                }
              }
            }
            candidates.push({
              element: node,
              tagKind: tag.toLowerCase(),
              indexed: remainingIndexed,
            });
            if (isLi) {
              const nestedLists = Array.from(node.querySelectorAll('ul, ol')).filter(
                (listEl) => listEl.parentElement?.closest('ul, ol, li') === node,
              );
              for (const nested of nestedLists) {
                visit(nested);
              }
            }
            return;
          }
        }
      }

      const indexed = indexElementText(doc, node, { skipNestedLists: isLi });
      if (indexed.alnumText.length > 0) {
        candidates.push({
          element: node,
          tagKind: tag.toLowerCase(),
          indexed,
        });
      }
      if (isLi) {
        const nestedLists = Array.from(node.querySelectorAll('ul, ol')).filter(
          (listEl) => listEl.parentElement?.closest('ul, ol, li') === node,
        );
        for (const nested of nestedLists) {
          visit(nested);
        }
      }
      return;
    }

    for (const child of getComposedChildElements(node)) {
      visit(child);
    }
  }

  visit(root);
  return candidates;
}

const LEAF_CONTAINER_TAGS = new Set(['DIV', 'SECTION', 'TD', 'ARTICLE', 'MAIN']);

function hasComposedBlockDescendant(
  doc: Document,
  root: Element,
  visited = new Set<Element>(),
): boolean {
  for (const child of getComposedChildElements(root)) {
    if (visited.has(child)) {
      continue;
    }
    visited.add(child);
    const tag = child.tagName.toUpperCase();
    if (
      SEMANTIC_BLOCK_TAGS.has(tag) ||
      LEAF_CONTAINER_TAGS.has(tag) ||
      tag === 'UL' ||
      tag === 'OL' ||
      tag === 'TABLE' ||
      inferCandidateHeadingLevel(doc, child) !== undefined
    ) {
      return true;
    }
    if (hasComposedBlockDescendant(doc, child, visited)) {
      return true;
    }
  }
  return false;
}

function collectLeafDivCandidateElements(doc: Document): CandidateElement[] {
  const root = doc.body ?? doc.documentElement;
  if (!root) {
    return [];
  }
  const candidates: CandidateElement[] = [];
  const visited = new Set<Element>();

  function visit(el: Element): void {
    if (visited.has(el) || shouldSkipSubtree(el)) {
      return;
    }
    visited.add(el);

    const tag = el.tagName.toUpperCase();
    if (
      el !== root &&
      LEAF_CONTAINER_TAGS.has(tag) &&
      !hasSkippedAncestor(el) &&
      !hasComposedBlockDescendant(doc, el)
    ) {
      const indexed = indexElementText(doc, el);
      if (indexed.alnumText.length > 0) {
        candidates.push({
          element: el,
          tagKind: tag.toLowerCase(),
          indexed,
        });
      }
      return;
    }

    for (const child of getComposedChildElements(el)) {
      visit(child);
    }
  }

  visit(root);

  if (candidates.length === 0 && !hasComposedBlockDescendant(doc, root)) {
    const indexed = indexElementText(doc, root);
    if (indexed.alnumText.length > 0) {
      candidates.push({
        element: root,
        tagKind: root.tagName.toLowerCase(),
        indexed,
      });
    }
  }

  return candidates;
}

function isTagKindCompatible(candKind: string, blockKind: BlockKind): boolean {
  if (candKind === blockKind) {
    return true;
  }
  if (HEADING_KINDS.has(candKind) && HEADING_KINDS.has(blockKind)) {
    return true;
  }
  if (candKind === 'p' && blockKind === 'h3') {
    return true;
  }
  return false;
}

function findAllOccurrences(
  haystack: string,
  needle: string,
  caseInsensitive = false,
): number[] {
  if (!needle) {
    return [];
  }
  const h = caseInsensitive ? haystack.toLowerCase() : haystack;
  const n = caseInsensitive ? needle.toLowerCase() : needle;
  const indices: number[] = [];
  let from = 0;
  while (from <= h.length - n.length) {
    const idx = h.indexOf(n, from);
    if (idx === -1) {
      break;
    }
    indices.push(idx);
    from = idx + Math.max(1, n.length);
  }
  return indices;
}

function pickOccurrenceIndex(
  occurrences: number[],
  occurrenceInBlock: number,
  targetStartInBlock: number,
): number | null {
  if (occurrences.length === 0) {
    return null;
  }
  if (occurrences.length === 1) {
    return occurrences[0];
  }
  if (
    occurrenceInBlock >= 0 &&
    occurrenceInBlock < occurrences.length &&
    targetStartInBlock >= 0
  ) {
    // Prefer occurrenceInBlock when it is close to targetStartInBlock, else closest
    const byOcc = occurrences[occurrenceInBlock];
    let closest = byOcc;
    let bestDist = Math.abs(byOcc - targetStartInBlock);
    for (const pos of occurrences) {
      const dist = Math.abs(pos - targetStartInBlock);
      if (dist < bestDist) {
        bestDist = dist;
        closest = pos;
      }
    }
    return bestDist < Math.abs(byOcc - targetStartInBlock) ? closest : byOcc;
  }
  if (occurrenceInBlock >= 0 && occurrenceInBlock < occurrences.length) {
    return occurrences[occurrenceInBlock];
  }
  let best = occurrences[0];
  let bestDist = Math.abs(best - Math.max(0, targetStartInBlock));
  for (const pos of occurrences) {
    const dist = Math.abs(pos - Math.max(0, targetStartInBlock));
    if (dist < bestDist) {
      bestDist = dist;
      best = pos;
    }
  }
  return best;
}

function expandTrailingPunctuationPos(
  endPos: DomCharPos | null,
  expectedEndChar: string,
): DomCharPos | null {
  if (!endPos || !endPos.node.isConnected) {
    return endPos;
  }
  const data = endPos.node.data;
  let offset = endPos.offset;
  let steps = 0;
  while (steps < 2 && offset + 1 < data.length) {
    const nextCh = data[offset + 1];
    if (/[.!?"'”’)\]]/.test(nextCh)) {
      if (steps === 0 || nextCh === expectedEndChar) {
        offset += 1;
        steps += 1;
        continue;
      }
    }
    break;
  }
  return offset === endPos.offset ? endPos : { node: endPos.node, offset };
}

function findChunkRangesInIndexed(
  doc: Document,
  indexed: IndexedDomText,
  chunkText: string,
  chunkStartInBlock: number,
  chunkOccurrenceInBlock: number,
  searchMinCleanIdx = 0,
): Range[] {
  const cleanedNeedle = cleanSpokenText(chunkText) || chunkText.trim();
  if (!cleanedNeedle || !indexed.cleanText) {
    return [];
  }

  const effectiveStartHint = searchMinCleanIdx + Math.max(0, chunkStartInBlock);

  // Tier 1: Exact cleaned text match (case-sensitive then case-insensitive)
  for (const ci of [false, true]) {
    const allMatches = findAllOccurrences(indexed.cleanText, cleanedNeedle, ci).filter(
      (idx) => idx >= searchMinCleanIdx,
    );
    const chosen = pickOccurrenceIndex(
      allMatches,
      chunkOccurrenceInBlock,
      effectiveStartHint,
    );
    if (chosen !== null) {
      const ranges = buildRangesFromPosSlice(
        doc,
        indexed.cleanPosMap,
        chosen,
        chosen + cleanedNeedle.length,
      );
      if (ranges.length > 0) {
        return ranges;
      }
    }
  }

  // Tier 2: Alphanumeric canonical match
  const alnumNeedle = toAlnum(cleanedNeedle);
  if (alnumNeedle.length > 0 && indexed.alnumText.length > 0) {
    const alnumHint = toAlnum(
      indexed.cleanText.slice(0, Math.min(effectiveStartHint, indexed.cleanText.length)),
    ).length;

    const alnumMatches = findAllOccurrences(indexed.alnumText, alnumNeedle, false).filter(
      (idx) => {
        const cleanIdx = indexed.alnumToCleanIdx[idx] ?? 0;
        return cleanIdx >= searchMinCleanIdx;
      },
    );
    const chosenAlnum = pickOccurrenceIndex(
      alnumMatches,
      chunkOccurrenceInBlock,
      alnumHint,
    );
    if (chosenAlnum !== null) {
      const cleanStart = indexed.alnumToCleanIdx[chosenAlnum];
      const lastAlnumIdx = chosenAlnum + alnumNeedle.length - 1;
      const cleanEndInclusive = indexed.alnumToCleanIdx[lastAlnumIdx];
      if (cleanStart !== undefined && cleanEndInclusive !== undefined) {
        const ranges = buildRangesFromPosSlice(
          doc,
          indexed.cleanPosMap,
          cleanStart,
          cleanEndInclusive + 1,
        );
        if (ranges.length > 0) {
          let lastPos: DomCharPos | null = null;
          for (let i = cleanEndInclusive; i >= cleanStart; i -= 1) {
            if (indexed.cleanPosMap[i]) {
              lastPos = indexed.cleanPosMap[i];
              break;
            }
          }
          const expectedLast = cleanedNeedle[cleanedNeedle.length - 1] ?? '';
          const expandedLast = expandTrailingPunctuationPos(lastPos, expectedLast);
          if (expandedLast && lastPos && expandedLast !== lastPos) {
            try {
              const lastRange = ranges[ranges.length - 1];
              if (getNodeRoot(lastRange.endContainer) === getNodeRoot(expandedLast.node)) {
                lastRange.setEnd(
                  expandedLast.node,
                  Math.max(0, Math.min(expandedLast.node.data.length, expandedLast.offset + 1)),
                );
              }
            } catch {
              // Keep existing end
            }
          }
          return ranges;
        }
      }
    }
  }

  // Tier 3: First 3-4 words & last 3-4 words anchor match in alnumText
  const words = cleanedNeedle.split(/\s+/).filter(Boolean);
  if (words.length >= 6 && indexed.alnumText.length > 0) {
    const headAlnum = toAlnum(words.slice(0, 3).join(' '));
    const tailAlnum = toAlnum(words.slice(-3).join(' '));
    if (headAlnum.length >= 4 && tailAlnum.length >= 4) {
      const headIdx = indexed.alnumText.indexOf(headAlnum);
      if (headIdx !== -1) {
        const tailSearchFrom = headIdx + headAlnum.length;
        const tailIdx = indexed.alnumText.indexOf(tailAlnum, tailSearchFrom);
        if (
          tailIdx !== -1 &&
          tailIdx + tailAlnum.length - headIdx <= Math.max(alnumNeedle.length * 2, 120)
        ) {
          const cleanStart = indexed.alnumToCleanIdx[headIdx];
          const cleanEndInclusive =
            indexed.alnumToCleanIdx[tailIdx + tailAlnum.length - 1];
          if (cleanStart !== undefined && cleanEndInclusive !== undefined) {
            const ranges = buildRangesFromPosSlice(
              doc,
              indexed.cleanPosMap,
              cleanStart,
              cleanEndInclusive + 1,
            );
            if (ranges.length > 0) {
              return ranges;
            }
          }
        }
      }
    }
  }

  return [];
}

function getScrollableAncestor(
  node: Node | null,
  win: Window,
  doc: Document,
): Element | null {
  let el: Element | null =
    node?.nodeType === 1 ? (node as Element) : node?.parentElement ?? null;
  const rootScrollEl = doc.scrollingElement ?? doc.documentElement;
  const visited = new Set<Element>();
  while (el && el !== rootScrollEl && el !== doc.body && !visited.has(el)) {
    visited.add(el);
    try {
      const style = win.getComputedStyle(el);
      if (
        (style.overflowY === 'auto' || style.overflowY === 'scroll') &&
        el.scrollHeight > el.clientHeight + 4
      ) {
        return el;
      }
    } catch {
      // Ignore getComputedStyle issues in detached/test environments
    }
    el = getComposedParentElement(el);
  }
  return null;
}

function gentleScrollRangeIntoView(
  range: Range,
  win: Window,
  doc: Document,
): void {
  if (typeof range.getBoundingClientRect !== 'function') {
    return;
  }
  const rect = range.getBoundingClientRect();
  if (!rect || (rect.width === 0 && rect.height === 0 && rect.top === 0 && rect.bottom === 0)) {
    return;
  }

  const ancestor = getScrollableAncestor(range.startContainer, win, doc);
  if (ancestor && typeof ancestor.getBoundingClientRect === 'function') {
    const cRect = ancestor.getBoundingClientRect();
    const margin = Math.min(100, Math.round(ancestor.clientHeight * 0.2));
    if (rect.top < cRect.top + margin || rect.bottom > cRect.bottom - margin) {
      const delta = rect.top - (cRect.top + ancestor.clientHeight * 0.35);
      if (typeof ancestor.scrollBy === 'function') {
        ancestor.scrollBy({ top: delta, behavior: 'smooth' });
      } else {
        ancestor.scrollTop += delta;
      }
    }
    return;
  }

  const vh = win.innerHeight || doc.documentElement?.clientHeight || 0;
  if (vh <= 0) {
    return;
  }
  const margin = Math.min(120, Math.round(vh * 0.2));
  if (rect.top < margin || rect.bottom > vh - margin) {
    const delta = rect.top - vh * 0.35;
    if (typeof win.scrollBy === 'function') {
      win.scrollBy({ top: delta, behavior: 'smooth' });
    }
  }
}

export function createPageHighlighter(options: PageHighlighterOptions = {}) {
  const doc = options.doc ?? globalThis.document;
  const win = options.win ?? doc?.defaultView ?? globalThis.window;

  const getHighlightsRegistry = (): HighlightRegistryLike | null => {
    if (options.highlights !== undefined) {
      return options.highlights;
    }
    const winCss = (win as unknown as { CSS?: { highlights?: HighlightRegistryLike } })?.CSS;
    if (winCss?.highlights) {
      return winCss.highlights;
    }
    const gCss = (globalThis as unknown as { CSS?: { highlights?: HighlightRegistryLike } })?.CSS;
    return gCss?.highlights ?? null;
  };

  const getHighlightCtor = ():
    | (new (...ranges: Range[]) => HighlightLike)
    | null => {
    if (options.highlightCtor) {
      return options.highlightCtor;
    }
    const winH = (
      win as unknown as { Highlight?: new (...ranges: Range[]) => HighlightLike }
    )?.Highlight;
    if (winH) {
      return winH;
    }
    const gH = (
      globalThis as unknown as {
        Highlight?: new (...ranges: Range[]) => HighlightLike;
      }
    )?.Highlight;
    return gH ?? null;
  };

  let sessionMode: 'none' | 'article' | 'selection' = 'none';
  let sessionBlocks: RawBlock[] = [];
  let matchedEntries: Array<MatchedBlockEntry | null> = [];
  let selectionIndexed: IndexedDomText | null = null;
  let selectionRanges: Range[] = [];
  let selectionSnapshot: SelectionEndpointSnapshot[] = [];
  let clearedNativeSelection = false;
  let sharedHighlightSheet: CSSStyleSheet | null | undefined;
  const adoptedShadowRoots = new Set<ShadowRoot>();

  const getOrCreateHighlightSheet = (): CSSStyleSheet | null => {
    if (sharedHighlightSheet !== undefined) {
      return sharedHighlightSheet;
    }
    const SheetCtor =
      (win as unknown as { CSSStyleSheet?: typeof CSSStyleSheet })?.CSSStyleSheet ??
      (globalThis as unknown as { CSSStyleSheet?: typeof CSSStyleSheet })
        .CSSStyleSheet;
    if (typeof SheetCtor !== 'function') {
      sharedHighlightSheet = null;
      return null;
    }
    try {
      const sheet = new SheetCtor();
      if (typeof sheet.replaceSync === 'function') {
        sheet.replaceSync(PAGE_HIGHLIGHT_CSS);
        sharedHighlightSheet = sheet;
        return sheet;
      }
      sharedHighlightSheet = null;
      return null;
    } catch {
      sharedHighlightSheet = null;
      return null;
    }
  };

  const getShadowRootForNode = (node: Node | null | undefined): ShadowRoot | null => {
    if (!node) {
      return null;
    }
    const root = getNodeRoot(node);
    if (root.nodeType === 11 && 'host' in root) {
      return root as ShadowRoot;
    }
    return null;
  };

  const ensureShadowRootStyle = (sr: ShadowRoot | null): void => {
    if (!sr || adoptedShadowRoots.has(sr)) {
      return;
    }
    const sheet = getOrCreateHighlightSheet();
    if (!sheet) {
      return;
    }
    try {
      const existing = sr.adoptedStyleSheets;
      if (Array.isArray(existing)) {
        if (!existing.includes(sheet)) {
          sr.adoptedStyleSheets = [...existing, sheet];
        }
        adoptedShadowRoots.add(sr);
      }
    } catch {
      // Ignore read-only or unsupported adoptedStyleSheets
    }
  };

  const ensureShadowRootsForRanges = (ranges: Range[]): void => {
    for (const r of ranges) {
      ensureShadowRootStyle(getShadowRootForNode(r.startContainer));
      ensureShadowRootStyle(getShadowRootForNode(r.endContainer));
    }
  };

  const ensureShadowRootsForEntries = (
    entries: Array<MatchedBlockEntry | null>,
  ): void => {
    for (const entry of entries) {
      if (!entry) continue;
      ensureShadowRootStyle(getShadowRootForNode(entry.element));
      ensureShadowRootsForRanges(entry.indexed.fullRanges);
    }
  };

  const detachShadowRootStyles = (): void => {
    const sheet = sharedHighlightSheet;
    if (sheet && adoptedShadowRoots.size > 0) {
      for (const sr of adoptedShadowRoots) {
        try {
          if (Array.isArray(sr.adoptedStyleSheets)) {
            sr.adoptedStyleSheets = sr.adoptedStyleSheets.filter(
              (s) => s !== sheet,
            );
          }
        } catch {
          // Ignore detached or unsupported shadowRoot
        }
      }
    }
    adoptedShadowRoots.clear();
  };

  const clear = (): void => {
    detachShadowRootStyles();
    const registry = getHighlightsRegistry();
    if (!registry) {
      return;
    }
    try {
      registry.delete(PAGE_HIGHLIGHT_BLOCK_NAME);
      registry.delete(PAGE_HIGHLIGHT_CHUNK_NAME);
    } catch {
      // Ignore registry errors
    }
  };

  const matchBlocksSequentially = (
    blocks: RawBlock[],
    candidates: CandidateElement[],
  ): Array<MatchedBlockEntry | null> => {
    const claimed = new Set<number>();
    const results: Array<MatchedBlockEntry | null> = new Array(blocks.length).fill(
      null,
    );
    let candCursor = 0;

    const findMatch = (
      block: RawBlock,
      fromIdx: number,
      toIdx: number,
    ): number => {
      const blockAlnum = toAlnum(block.text);
      if (!blockAlnum) {
        return -1;
      }

      // Pass 1: exact alnum match with compatible tag
      for (let i = fromIdx; i < toIdx; i += 1) {
        if (claimed.has(i)) continue;
        const cand = candidates[i];
        if (
          cand.indexed.alnumText === blockAlnum &&
          isTagKindCompatible(cand.tagKind, block.kind)
        ) {
          return i;
        }
      }

      // Pass 2: exact alnum match regardless of tag
      for (let i = fromIdx; i < toIdx; i += 1) {
        if (claimed.has(i)) continue;
        if (candidates[i].indexed.alnumText === blockAlnum) {
          return i;
        }
      }

      // Pass 3: containment match for substantial blocks
      if (blockAlnum.length >= 12) {
        for (let i = fromIdx; i < toIdx; i += 1) {
          if (claimed.has(i)) continue;
          const candAlnum = candidates[i].indexed.alnumText;
          if (
            candAlnum.includes(blockAlnum) ||
            (candAlnum.length >= 12 && blockAlnum.includes(candAlnum))
          ) {
            return i;
          }
        }
      }

      return -1;
    };

    for (let bIdx = 0; bIdx < blocks.length; bIdx += 1) {
      const block = blocks[bIdx];
      let matchedIdx = findMatch(block, candCursor, candidates.length);
      if (matchedIdx !== -1) {
        claimed.add(matchedIdx);
        results[bIdx] = {
          element: candidates[matchedIdx].element,
          indexed: candidates[matchedIdx].indexed,
        };
        candCursor = matchedIdx + 1;
        continue;
      }

      // Fallback: check unclaimed earlier candidates (e.g. Readability hoisted <h1>)
      matchedIdx = findMatch(block, 0, candCursor);
      if (matchedIdx !== -1) {
        claimed.add(matchedIdx);
        results[bIdx] = {
          element: candidates[matchedIdx].element,
          indexed: candidates[matchedIdx].indexed,
        };
      }
      // Do NOT advance candCursor on miss
    }

    return results;
  };

  const prepareArticleSession = (blocks: RawBlock[]): void => {
    clear();
    sessionMode = 'article';
    sessionBlocks = [...blocks];
    selectionIndexed = null;
    selectionRanges = [];
    selectionSnapshot = [];
    clearedNativeSelection = false;

    if (!doc) {
      matchedEntries = [];
      return;
    }

    const semanticCandidates = collectSemanticCandidateElements(doc);
    let results = matchBlocksSequentially(blocks, semanticCandidates);

    if (blocks.length > 0 && results.every((entry) => entry === null)) {
      const leafCandidates = collectLeafDivCandidateElements(doc);
      if (leafCandidates.length > 0) {
        results = matchBlocksSequentially(blocks, leafCandidates);
      }
    }

    matchedEntries = results;
    ensureShadowRootsForEntries(results);
  };

  const prepareSelectionSession = (
    blocks: RawBlock[],
    selection: Selection | null,
    resolvedRanges?: Range[],
  ): void => {
    clear();
    sessionMode = 'selection';
    sessionBlocks = [...blocks];
    matchedEntries = [];
    clearedNativeSelection = false;

    const cloned: Range[] = [];
    const snapshot: SelectionEndpointSnapshot[] = [];

    if (resolvedRanges && resolvedRanges.length > 0) {
      for (const r of resolvedRanges) {
        if (!r || r.collapsed) {
          continue;
        }
        try {
          cloned.push(r.cloneRange());
          snapshot.push({
            startContainer: r.startContainer,
            startOffset: r.startOffset,
            endContainer: r.endContainer,
            endOffset: r.endOffset,
          });
        } catch {
          // Ignore invalid range
        }
      }
    } else if (selection && selection.rangeCount > 0) {
      for (let i = 0; i < selection.rangeCount; i += 1) {
        const r = selection.getRangeAt(i);
        if (!r.collapsed) {
          cloned.push(r.cloneRange());
          snapshot.push({
            startContainer: r.startContainer,
            startOffset: r.startOffset,
            endContainer: r.endContainer,
            endOffset: r.endOffset,
          });
        }
      }
    }

    selectionRanges = cloned;
    selectionSnapshot = snapshot;
    ensureShadowRootsForRanges(cloned);
    selectionIndexed =
      doc && cloned.length > 0 ? indexRangesText(doc, cloned) : null;
    if (selectionIndexed) {
      ensureShadowRootsForRanges(selectionIndexed.fullRanges);
    }
  };

  const getSnapshotShadowRoots = (): ShadowRoot[] => {
    const roots = new Set<ShadowRoot>();
    for (const s of selectionSnapshot) {
      const srStart = getShadowRootForNode(s.startContainer);
      if (srStart) roots.add(srStart);
      const srEnd = getShadowRootForNode(s.endContainer);
      if (srEnd) roots.add(srEnd);
    }
    return Array.from(roots);
  };

  const doesCurrentSelectionMatchSnapshot = (): boolean => {
    if (selectionSnapshot.length === 0) {
      return false;
    }

    const shadowRoots = getSnapshotShadowRoots();
    const sel = win && typeof win.getSelection === 'function' ? win.getSelection() : null;

    if (shadowRoots.length === 0) {
      if (!sel || sel.rangeCount !== selectionSnapshot.length) {
        return false;
      }
      for (let i = 0; i < sel.rangeCount; i += 1) {
        const r = sel.getRangeAt(i);
        const s = selectionSnapshot[i];
        if (
          r.startContainer !== s.startContainer ||
          r.startOffset !== s.startOffset ||
          r.endContainer !== s.endContainer ||
          r.endOffset !== s.endOffset
        ) {
          return false;
        }
      }
      return true;
    }

    if (sel) {
      const composedSel = sel as Selection & {
        getComposedRanges?: (opts?: { shadowRoots?: ShadowRoot[] }) => Array<{
          startContainer: Node;
          startOffset: number;
          endContainer: Node;
          endOffset: number;
          collapsed: boolean;
        }>;
      };
      if (typeof composedSel.getComposedRanges === 'function') {
        try {
          const composed = composedSel.getComposedRanges({ shadowRoots });
          if (Array.isArray(composed) && composed.length > 0) {
            const nonCollapsed = composed.filter((c) => c && !c.collapsed);
            if (nonCollapsed.length === 1) {
              const firstSnap = selectionSnapshot[0];
              const lastSnap = selectionSnapshot[selectionSnapshot.length - 1];
              const c = nonCollapsed[0];
              if (
                c.startContainer === firstSnap.startContainer &&
                c.startOffset === firstSnap.startOffset &&
                c.endContainer === lastSnap.endContainer &&
                c.endOffset === lastSnap.endOffset
              ) {
                return true;
              }
            }
          }
        } catch {
          // Ignore getComposedRanges errors
        }
      }
    }

    if (shadowRoots.length === 1) {
      const sr = shadowRoots[0] as ShadowRoot & {
        getSelection?: () => Selection | null;
      };
      const srSel = sr.getSelection?.() ?? null;
      if (srSel && srSel.rangeCount === selectionSnapshot.length) {
        let allMatch = true;
        for (let i = 0; i < srSel.rangeCount; i += 1) {
          const r = srSel.getRangeAt(i);
          const s = selectionSnapshot[i];
          if (
            r.startContainer !== s.startContainer ||
            r.startOffset !== s.startOffset ||
            r.endContainer !== s.endContainer ||
            r.endOffset !== s.endOffset
          ) {
            allMatch = false;
            break;
          }
        }
        if (allMatch) {
          return true;
        }
      }
    }

    return false;
  };

  const relocateArticleEntry = (msg: HighlightChunkCommand): MatchedBlockEntry | null => {
    if (!doc) {
      return null;
    }
    const blockAlnum = toAlnum(msg.blockText);
    if (!blockAlnum) {
      return null;
    }
    const candidates = [
      ...collectSemanticCandidateElements(doc),
      ...collectLeafDivCandidateElements(doc),
    ];

    const exactSameTag = candidates.find(
      (c) =>
        c.indexed.alnumText === blockAlnum &&
        isTagKindCompatible(c.tagKind, msg.blockKind),
    );
    const exactAnyTag =
      exactSameTag ?? candidates.find((c) => c.indexed.alnumText === blockAlnum);
    const contains =
      exactAnyTag ??
      (blockAlnum.length >= 12
        ? candidates.find((c) => c.indexed.alnumText.includes(blockAlnum))
        : undefined);

    if (!contains) {
      return null;
    }
    const entry: MatchedBlockEntry = {
      element: contains.element,
      indexed: contains.indexed,
    };
    matchedEntries[msg.blockIndex] = entry;
    ensureShadowRootsForEntries([entry]);
    return entry;
  };

  const highlightChunk = (msg: HighlightChunkCommand): void => {
    if (!doc) {
      return;
    }
    const registry = getHighlightsRegistry();
    const HighlightCtor = getHighlightCtor();
    if (!registry || !HighlightCtor) {
      return;
    }

    let blockRanges: Range[] = [];
    let chunkRanges: Range[] = [];
    let shouldClearSelection = false;

    if (sessionMode === 'selection') {
      if (
        selectionIndexed &&
        selectionRanges.every(
          (r) => r.startContainer.isConnected && r.endContainer.isConnected,
        )
      ) {
        let blockStartInSelection = 0;
        const cleanBlock = cleanSpokenText(msg.blockText);
        if (cleanBlock && msg.blockIndex > 0 && sessionBlocks.length > msg.blockIndex) {
          let cursor = 0;
          for (let i = 0; i < msg.blockIndex; i += 1) {
            const prevClean = cleanSpokenText(sessionBlocks[i]?.text ?? '');
            if (prevClean) {
              const foundPrev = selectionIndexed.cleanText.indexOf(prevClean, cursor);
              if (foundPrev !== -1) {
                cursor = foundPrev + prevClean.length;
              }
            }
          }
          const foundBlock = selectionIndexed.cleanText.indexOf(cleanBlock, cursor);
          if (foundBlock !== -1) {
            blockStartInSelection = foundBlock;
          } else {
            blockStartInSelection = cursor;
          }
        }

        chunkRanges = findChunkRangesInIndexed(
          doc,
          selectionIndexed,
          msg.chunkText,
          msg.chunkStartInBlock,
          msg.chunkOccurrenceInBlock,
          blockStartInSelection,
        );
        if (chunkRanges.length === 0) {
          chunkRanges = findChunkRangesInIndexed(
            doc,
            selectionIndexed,
            msg.chunkText,
            msg.chunkStartInBlock,
            msg.chunkOccurrenceInBlock,
            0,
          );
        }
        blockRanges = selectionIndexed.fullRanges;

        if (!clearedNativeSelection && doesCurrentSelectionMatchSnapshot()) {
          shouldClearSelection = true;
        }
      } else {
        const entry = relocateArticleEntry(msg);
        if (entry) {
          blockRanges = entry.indexed.fullRanges;
          chunkRanges = findChunkRangesInIndexed(
            doc,
            entry.indexed,
            msg.chunkText,
            msg.chunkStartInBlock,
            msg.chunkOccurrenceInBlock,
          );
        }
      }
    } else {
      let entry = matchedEntries[msg.blockIndex] ?? null;
      const expectedAlnum = toAlnum(msg.blockText);
      const isValid =
        entry !== null &&
        entry.element.isConnected &&
        (entry.indexed.alnumText === expectedAlnum ||
          (expectedAlnum.length >= 12 &&
            (entry.indexed.alnumText.includes(expectedAlnum) ||
              expectedAlnum.includes(entry.indexed.alnumText))));

      if (!isValid) {
        entry = relocateArticleEntry(msg);
      } else if (entry) {
        // Re-index if text nodes changed inside the connected element
        const elTag = entry.element.tagName.toUpperCase();
        const isLi = elTag === 'LI';
        let skipElements: Set<Element> | undefined;
        if (isLi || elTag === 'BLOCKQUOTE') {
          const childHeadings = findDirectOwnedChildHeadings(
            entry.element,
            isLi ? 'LI' : 'BLOCKQUOTE',
          );
          if (childHeadings.length > 0) {
            const candidateSet = new Set(childHeadings);
            const probe = indexElementText(doc, entry.element, {
              skipNestedLists: isLi,
              skipElements: candidateSet,
            });
            if (probe.alnumText.length > 0) {
              skipElements = candidateSet;
            }
          }
        }
        const freshIndexed = indexElementText(doc, entry.element, {
          skipNestedLists: isLi,
          skipElements,
        });
        entry = { element: entry.element, indexed: freshIndexed };
        matchedEntries[msg.blockIndex] = entry;
      }

      if (entry) {
        ensureShadowRootsForEntries([entry]);
        blockRanges = entry.indexed.fullRanges;
        chunkRanges = findChunkRangesInIndexed(
          doc,
          entry.indexed,
          msg.chunkText,
          msg.chunkStartInBlock,
          msg.chunkOccurrenceInBlock,
        );
      }
    }

    if (blockRanges.length === 0 && chunkRanges.length === 0) {
      clear();
      return;
    }

    ensureShadowRootsForRanges(blockRanges);
    ensureShadowRootsForRanges(chunkRanges);

    try {
      if (blockRanges.length > 0) {
        const blockHl = new HighlightCtor(...blockRanges);
        blockHl.priority = 1;
        registry.set(PAGE_HIGHLIGHT_BLOCK_NAME, blockHl);
      } else {
        registry.delete(PAGE_HIGHLIGHT_BLOCK_NAME);
      }

      const activeChunkRanges = chunkRanges.length > 0 ? chunkRanges : blockRanges;
      if (activeChunkRanges.length > 0) {
        const chunkHl = new HighlightCtor(...activeChunkRanges);
        chunkHl.priority = 2;
        registry.set(PAGE_HIGHLIGHT_CHUNK_NAME, chunkHl);
      } else {
        registry.delete(PAGE_HIGHLIGHT_CHUNK_NAME);
      }
    } catch {
      return;
    }

    if (
      shouldClearSelection &&
      (blockRanges.length > 0 || chunkRanges.length > 0) &&
      !clearedNativeSelection &&
      doesCurrentSelectionMatchSnapshot()
    ) {
      win?.getSelection()?.removeAllRanges();
      for (const sr of getSnapshotShadowRoots()) {
        try {
          (sr as ShadowRoot & { getSelection?: () => Selection | null })
            .getSelection?.()
            ?.removeAllRanges?.();
        } catch {
          // Ignore shadow selection clear error
        }
      }
      clearedNativeSelection = true;
    }

    const scrollTarget = chunkRanges[0] ?? blockRanges[0] ?? null;
    if (msg.autoScroll && scrollTarget && win) {
      gentleScrollRangeIntoView(scrollTarget, win, doc);
    }
  };

  return {
    prepareArticleSession,
    prepareSelectionSession,
    highlightChunk,
    clear,
    getSessionMode: () => sessionMode,
    getMatchedElementsCount: () => matchedEntries.filter(Boolean).length,
  };
}
