import type { BlockKind, RawBlock } from '../shared/types.js';
import {
  assignListIndices,
  cleanSpokenText,
  inferElementHeadingLevel,
  stripBoilerplateFromRoot,
  walkSemanticBlocks,
} from './noise-filter.js';

const SEMANTIC_SELECTOR =
  'h1, h2, h3, h4, h5, h6, [role="heading"], p, blockquote, li, figcaption';
const MAX_SHADOW_ROOTS = 2000;
const MAX_SHADOW_DEPTH = 16;
const SELECTABLE_INPUT_TYPES = new Set(['text', 'search', 'url', 'tel', 'email', '']);

const CROSS_ROOT_SKIP_TAGS = new Set([
  'SCRIPT',
  'STYLE',
  'NOSCRIPT',
  'TEMPLATE',
  'SVG',
  'NAV',
  'FOOTER',
  'ASIDE',
  'DEVSITE-ACTIONS',
  'DEVSITE-FEATURE-TOOLTIP',
  'DEVSITE-BOOKMARK',
  'DEVSITE-LLM-TOOLS',
  'DEVSITE-FEEDBACK',
  'DEVSITE-THUMB-RATING',
]);

const NON_SEMANTIC_BLOCK_TAGS = new Set([
  'DIV',
  'SECTION',
  'ARTICLE',
  'HEADER',
  'MAIN',
  'TR',
  'ASIDE',
]);

const COMPOSED_SKIP_TAGS = new Set([
  'SCRIPT',
  'STYLE',
  'NOSCRIPT',
  'TEMPLATE',
  'SVG',
  'HEAD',
]);

interface ComposedStaticRangeLike {
  startContainer: Node;
  startOffset: number;
  endContainer: Node;
  endOffset: number;
  collapsed: boolean;
}

interface SelectionLikeWithComposedRanges {
  getComposedRanges?: (options?: {
    shadowRoots?: ShadowRoot[];
  }) => ComposedStaticRangeLike[];
}

interface ShadowRootWithSelection extends ShadowRoot {
  getSelection?: () => Selection | null;
}

function getNodeRoot(node: Node): Node {
  if (typeof node.getRootNode === 'function') {
    return node.getRootNode();
  }
  return node.ownerDocument ?? node;
}

function collectOpenShadowRoots(doc: Document): ShadowRoot[] {
  const rootEl = doc.documentElement;
  if (!rootEl) {
    return [];
  }

  const roots: ShadowRoot[] = [];
  const seen = new Set<ShadowRoot>();
  const queue: Array<{ container: Element | ShadowRoot; depth: number }> = [
    { container: rootEl, depth: 0 },
  ];

  const enqueueShadowRoot = (
    sr: ShadowRoot | null | undefined,
    depth: number,
  ): void => {
    if (
      !sr ||
      seen.has(sr) ||
      roots.length >= MAX_SHADOW_ROOTS ||
      depth > MAX_SHADOW_DEPTH
    ) {
      return;
    }
    seen.add(sr);
    roots.push(sr);
    queue.push({ container: sr, depth });
  };

  while (queue.length > 0 && roots.length < MAX_SHADOW_ROOTS) {
    const current = queue.shift()!;
    if ('shadowRoot' in current.container && current.container.shadowRoot) {
      enqueueShadowRoot(current.container.shadowRoot, current.depth + 1);
    }
    if (current.depth >= MAX_SHADOW_DEPTH) {
      continue;
    }
    const descendants = current.container.querySelectorAll('*');
    for (const el of Array.from(descendants)) {
      if (roots.length >= MAX_SHADOW_ROOTS) {
        break;
      }
      if (el.shadowRoot) {
        enqueueShadowRoot(el.shadowRoot, current.depth + 1);
      }
    }
  }

  return roots;
}

export function hasEmbeddedIframeInComposedTree(doc: Document): boolean {
  if (doc.querySelector('iframe') !== null) {
    return true;
  }
  const shadowRoots = collectOpenShadowRoots(doc);
  return shadowRoots.some((sr) => sr.querySelector('iframe') !== null);
}

function getDeepActiveElement(doc: Document): Element | null {
  let active: Element | null = doc.activeElement;
  const visited = new Set<Element>();
  while (active && !visited.has(active)) {
    visited.add(active);
    const shadowActive = active.shadowRoot?.activeElement ?? null;
    if (!shadowActive || shadowActive === active) {
      break;
    }
    active = shadowActive;
  }
  return active;
}

function getSelectedTextFromFormControl(el: Element): string | null {
  const tag = el.tagName?.toUpperCase();
  if (tag !== 'TEXTAREA' && tag !== 'INPUT') {
    return null;
  }
  if (tag === 'INPUT') {
    const input = el as HTMLInputElement;
    const rawAttrType = el.getAttribute('type');
    const normalizedType = (rawAttrType ?? input.type ?? 'text')
      .trim()
      .toLowerCase();
    const effectiveType = (input.type || normalizedType || 'text').toLowerCase();
    if (!SELECTABLE_INPUT_TYPES.has(effectiveType)) {
      return null;
    }
  }

  const control = el as HTMLTextAreaElement | HTMLInputElement;
  try {
    const start = control.selectionStart;
    const end = control.selectionEnd;
    if (start == null || end == null || end <= start) {
      return null;
    }
    const selected = (control.value ?? '').slice(start, end);
    return selected.trim().length > 0 ? selected : null;
  } catch {
    return null;
  }
}

function findFormControlSelection(
  doc: Document,
  shadowRoots: ShadowRoot[],
): string | null {
  const active = getDeepActiveElement(doc);
  if (active) {
    const activeSelected = getSelectedTextFromFormControl(active);
    if (activeSelected) {
      return activeSelected;
    }
  }

  const roots: Array<Document | ShadowRoot> = [doc, ...shadowRoots];
  for (const root of roots) {
    const controls = root.querySelectorAll('textarea, input');
    for (const control of Array.from(controls)) {
      const selected = getSelectedTextFromFormControl(control);
      if (selected) {
        return selected;
      }
    }
  }

  return null;
}

function getWrappedFormControl(range: ComposedStaticRangeLike): Element | null {
  if (range.startContainer === range.endContainer) {
    const container = range.startContainer;
    if (container.nodeType === 1 /* ELEMENT_NODE */) {
      const tag = (container as Element).tagName?.toUpperCase();
      if (tag === 'TEXTAREA' || tag === 'INPUT') {
        return container as Element;
      }
      if (range.endOffset - range.startOffset === 1) {
        const child = container.childNodes?.[range.startOffset];
        if (child && child.nodeType === 1 /* ELEMENT_NODE */) {
          const childTag = (child as Element).tagName?.toUpperCase();
          if (childTag === 'TEXTAREA' || childTag === 'INPUT') {
            return child as Element;
          }
        }
      }
    } else if (
      container.nodeType === 3 /* TEXT_NODE */ &&
      container.parentElement?.tagName?.toUpperCase() === 'TEXTAREA'
    ) {
      return container.parentElement;
    }
  }
  return null;
}

function getFormControlFromRanges(
  ranges: ComposedStaticRangeLike[],
): Element | null {
  if (ranges.length === 0) {
    return null;
  }
  let matched: Element | null = null;
  for (const range of ranges) {
    const control = getWrappedFormControl(range);
    if (!control) {
      return null;
    }
    if (matched && matched !== control) {
      return null;
    }
    matched = control;
  }
  return matched;
}

const CROSS_ROOT_BLOCK_TAGS = new Set([
  'P',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'LI',
  'BLOCKQUOTE',
  'DIV',
  'SECTION',
  'ARTICLE',
  'FIGCAPTION',
]);

function containsNodeInComposedTree(
  container: Node,
  target: Node,
  visited = new Set<Node>(),
): boolean {
  if (container === target) {
    return true;
  }
  if (visited.has(container)) {
    return false;
  }
  visited.add(container);

  if (container.nodeType === 1 /* ELEMENT_NODE */) {
    const el = container as Element;
    if (el.shadowRoot && containsNodeInComposedTree(el.shadowRoot, target, visited)) {
      return true;
    }
    if (
      el.tagName.toUpperCase() === 'SLOT' &&
      typeof (el as HTMLSlotElement).assignedNodes === 'function'
    ) {
      const assigned = (el as HTMLSlotElement).assignedNodes({ flatten: true });
      if (assigned.length > 0) {
        return assigned.some((child) => containsNodeInComposedTree(child, target, visited));
      }
    }
  }

  for (const child of Array.from(container.childNodes)) {
    if (containsNodeInComposedTree(child, target, visited)) {
      return true;
    }
  }
  return false;
}

function cloneComposedRangeSlice(
  rootNode: Node,
  range: ComposedStaticRangeLike,
  doc: Document,
): DocumentFragment | null {
  const fragment = doc.createDocumentFragment();
  let started = false;
  let finished = false;

  const visit = (node: Node, targetParent: Node): void => {
    if (finished) {
      return;
    }

    if (node.nodeType === 3 /* TEXT_NODE */) {
      const fullText = node.textContent ?? '';
      let slice = '';
      if (node === range.startContainer && node === range.endContainer) {
        started = true;
        finished = true;
        slice = fullText.slice(
          Math.max(0, range.startOffset),
          Math.max(0, range.endOffset),
        );
      } else if (node === range.startContainer) {
        started = true;
        slice = fullText.slice(Math.max(0, range.startOffset));
      } else if (node === range.endContainer) {
        if (started) {
          slice = fullText.slice(0, Math.max(0, range.endOffset));
        }
        finished = true;
      } else if (started) {
        slice = fullText;
      }

      if (slice.length > 0) {
        targetParent.appendChild(doc.createTextNode(slice));
      }
      return;
    }

    if (node.nodeType === 1 /* ELEMENT_NODE */) {
      const el = node as Element;
      const tag = el.tagName.toUpperCase();

      if (COMPOSED_SKIP_TAGS.has(tag)) {
        const hasEndpoint =
          containsNodeInComposedTree(el, range.startContainer) ||
          containsNodeInComposedTree(el, range.endContainer);
        if (!hasEndpoint) {
          return;
        }
      }

      if (tag === 'BR') {
        if (started && !finished) {
          targetParent.appendChild(doc.createElement('br'));
        }
        if (node === range.endContainer) {
          finished = true;
        }
        return;
      }

      if (
        tag === 'SLOT' &&
        typeof (el as HTMLSlotElement).assignedNodes === 'function'
      ) {
        const assigned = (el as HTMLSlotElement).assignedNodes({ flatten: true });
        const children = assigned.length > 0 ? assigned : Array.from(el.childNodes);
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
          visit(children[i], targetParent);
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
        return;
      }

      const isDocumentWrapper = tag === 'HTML' || tag === 'BODY';
      const nextParent = isDocumentWrapper
        ? targetParent
        : doc.importNode(el, false);

      const isStartNode = node === range.startContainer;
      const isEndNode = node === range.endContainer;

      if (el.shadowRoot) {
        if (isStartNode && range.startOffset === 0) {
          started = true;
        }
        visit(el.shadowRoot, nextParent);
        if (!isDocumentWrapper && nextParent.childNodes.length > 0) {
          targetParent.appendChild(nextParent);
        }
        if (isEndNode) {
          finished = true;
        }
        return;
      }

      const children = Array.from(el.childNodes);
      const startIdx = isStartNode ? range.startOffset : 0;
      const endIdx = isEndNode ? range.endOffset : children.length;

      if (isStartNode && startIdx === 0) {
        started = true;
      }
      for (let i = 0; i < children.length; i += 1) {
        if (isEndNode && i >= endIdx) {
          finished = true;
          break;
        }
        if (isStartNode && i < startIdx) {
          continue;
        }
        if (isStartNode && i === startIdx) {
          started = true;
        }
        visit(children[i], nextParent);
        if (finished) {
          break;
        }
      }
      if (isStartNode && startIdx >= children.length) {
        started = true;
      }
      if (isEndNode) {
        finished = true;
      }
      if (!isDocumentWrapper && nextParent.childNodes.length > 0) {
        targetParent.appendChild(nextParent);
      }
      return;
    }

    // DocumentFragment / ShadowRoot / Document
    const children = Array.from(node.childNodes);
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
      visit(children[i], targetParent);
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

  visit(rootNode, fragment);
  return fragment.childNodes.length > 0 ? fragment : null;
}

function extractCrossRootRangeText(
  doc: Document,
  range: ComposedStaticRangeLike,
): string {
  const root = doc.documentElement;
  if (!root) {
    return '';
  }

  let started = false;
  let finished = false;
  let out = '';

  const getComposedChildren = (node: Node): Node[] => {
    if (node.nodeType === 1 /* ELEMENT_NODE */) {
      const el = node as Element;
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
    }
    return Array.from(node.childNodes);
  };

  const visit = (node: Node, inSkippedSubtree = false): void => {
    if (finished) {
      return;
    }
    if (node.nodeType === 1 /* ELEMENT_NODE */) {
      const el = node as Element;
      const tag = el.tagName.toUpperCase();
      if (tag === 'HEAD' || CROSS_ROOT_SKIP_TAGS.has(tag)) {
        const hasEndpoint =
          containsNodeInComposedTree(el, range.startContainer) ||
          containsNodeInComposedTree(el, range.endContainer);
        if (!hasEndpoint) {
          return;
        }
        inSkippedSubtree = true;
      }
    }

    if (node.nodeType === 3 /* TEXT_NODE */) {
      const text = node.textContent ?? '';
      if (node === range.startContainer && node === range.endContainer) {
        if (!inSkippedSubtree) {
          out += text.slice(range.startOffset, range.endOffset);
        }
        started = true;
        finished = true;
        return;
      }
      if (node === range.startContainer) {
        started = true;
        if (!inSkippedSubtree) {
          out += text.slice(range.startOffset);
        }
        return;
      }
      if (node === range.endContainer) {
        if (started && !inSkippedSubtree) {
          out += text.slice(0, range.endOffset);
        }
        finished = true;
        return;
      }
      if (started && !inSkippedSubtree) {
        out += text;
      }
      return;
    }

    if (node.nodeType === 1 /* ELEMENT_NODE */ && (node as Element).shadowRoot) {
      const el = node as Element;
      const isStartHost = node === range.startContainer;
      const isEndHost = node === range.endContainer;
      if (isStartHost && range.startOffset === 0) {
        started = true;
      }
      visit(el.shadowRoot!, inSkippedSubtree);
      if (isEndHost) {
        finished = true;
      }
      return;
    }

    const children = getComposedChildren(node);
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
      visit(children[i], inSkippedSubtree);
      if (finished) {
        return;
      }
    }

    if (isStartNode && startIdx >= children.length) {
      started = true;
    }
    if (isEndNode) {
      finished = true;
      return;
    }
    if (started && !inSkippedSubtree && node.nodeType === 1) {
      const tag = (node as Element).tagName.toUpperCase();
      if (tag === 'BR') {
        out += '\n';
      } else if (CROSS_ROOT_BLOCK_TAGS.has(tag)) {
        out += '\n\n';
      }
    }
  };

  visit(root);
  return out;
}

const PLAIN_HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*$/;
const PLAIN_LIST_ITEM_RE = /^(?:[-*+•◦▪]|\d+[.)])\s+(.+)$/;
const PLAIN_BLOCKQUOTE_RE = /^>\s?(.*)$/;
const SENTENCE_END_PUNCT_RE = /[.!?]["'”’)\]]*$/;

const INLINE_HEADING_FINITE_VERBS_RE =
  /\b(?:is|are|was|were|be|been|being|am|have|has|had|do|does|did|can|could|will|would|shall|should|may|might|must|follow|follows|followed|use|uses|used|decide|decides|decided|learn|learns|learned|explore|explores|explored|met|see|saw|seen|make|makes|made|help|helps|helped|work|works|worked|allow|allows|allowed|need|needs|needed|want|wants|wanted|keep|keeps|kept|provide|provides|provided|create|creates|created)\b/i;

const INLINE_HEADING_FORBIDDEN_END_WORDS = new Set([
  'dr.',
  'mr.',
  'mrs.',
  'ms.',
  'prof.',
  'st.',
  'dr',
  'mr',
  'mrs',
  'ms',
  'prof',
  'st',
  'vs.',
  'v.',
  'in',
  'at',
  'on',
  'of',
  'to',
  'for',
  'by',
  'with',
  'from',
  'as',
  'into',
  'onto',
  'upon',
  'about',
  'and',
  'or',
  'nor',
  'but',
  'yet',
  'so',
  'the',
  'a',
  'an',
]);

const INLINE_SENTENCE_OPENERS = new Set([
  'a',
  'an',
  'the',
  'this',
  'these',
  'those',
  'in',
  'when',
  'while',
  'for',
  'with',
  'by',
  'if',
  'you',
  'we',
  'they',
  'it',
  'its',
  'there',
  'here',
  'traditional',
  'modern',
  'watch',
  'select',
  'click',
  'choose',
  'learn',
  'explore',
  'read',
  'review',
  'use',
  'follow',
  'each',
  'every',
  'most',
  'some',
  'many',
  'all',
  'both',
  'several',
  'few',
  'before',
  'after',
  'during',
  'unlike',
  'however',
  'although',
  'because',
  'since',
  'once',
  'today',
  'as',
  'to',
  'our',
  'your',
  'their',
  'such',
  'other',
  'another',
  'first',
  'second',
  'third',
  'next',
  'finally',
  'autonomous',
  'artificial',
  'generative',
]);

const ABBREVIATION_WORDS = new Set([
  'dr.',
  'mr.',
  'mrs.',
  'ms.',
  'prof.',
  'sr.',
  'jr.',
  'st.',
  'vs.',
  'v.',
  'e.g.',
  'i.e.',
  'etc.',
  'fig.',
  'eq.',
  'no.',
  'vol.',
  'inc.',
  'ltd.',
]);

function isTitleLikeLine(line: string): boolean {
  const words = line.split(/\s+/).filter(Boolean);
  return (
    line.length >= 2 &&
    line.length <= 100 &&
    words.length <= 12 &&
    /^[\p{Lu}\d]/u.test(line) &&
    !/[.,;:\-—–(!?]$/.test(line)
  );
}

function isSentenceAbbreviationAt(text: string, periodIdx: number): boolean {
  let start = periodIdx;
  while (start > 0 && !/\s/.test(text[start - 1])) {
    start -= 1;
  }
  const token = text.slice(start, periodIdx + 1).toLowerCase();
  if (ABBREVIATION_WORDS.has(token)) {
    return true;
  }
  if (/^[a-z]\.$/i.test(token)) {
    return true;
  }
  return false;
}

function findNextSentenceEnd(text: string, fromIdx: number): number {
  for (let i = fromIdx; i < text.length; i += 1) {
    const ch = text[i];
    if (ch !== '.' && ch !== '!' && ch !== '?') {
      continue;
    }
    if (ch === '.' && isSentenceAbbreviationAt(text, i)) {
      continue;
    }
    let end = i + 1;
    while (end < text.length && /["'”’)\]]/.test(text[end])) {
      end += 1;
    }
    if (end === text.length || /\s/.test(text[end])) {
      return end;
    }
  }
  return -1;
}

function isValidInlineHeadingCandidate(heading: string): boolean {
  if (heading.length < 2 || heading.length > 80) {
    return false;
  }
  if (!/^\p{Lu}/u.test(heading)) {
    return false;
  }
  if (/[.,;:!?]$/.test(heading) || /[?!]/.test(heading)) {
    return false;
  }
  const words = heading.split(/\s+/).filter(Boolean);
  if (words.length < 2 || words.length > 10) {
    return false;
  }
  for (const w of words) {
    const stripped = w.replace(/^["'“(]+|["'”)]+$/g, '');
    if (/[.!?]/.test(stripped)) {
      const lower = stripped.toLowerCase();
      if (lower !== 'vs.' && lower !== 'v.') {
        return false;
      }
    }
  }
  if (INLINE_HEADING_FINITE_VERBS_RE.test(heading)) {
    return false;
  }
  const lastWord = words[words.length - 1].toLowerCase();
  if (INLINE_HEADING_FORBIDDEN_END_WORDS.has(lastWord)) {
    return false;
  }
  return true;
}

function trySplitFlatSingleLineSelection(text: string): RawBlock[] | null {
  const cleanedFlat = cleanSpokenText(text);
  if (!cleanedFlat || cleanedFlat.length < 35) {
    return null;
  }
  if (
    PLAIN_HEADING_RE.test(cleanedFlat) ||
    PLAIN_BLOCKQUOTE_RE.test(cleanedFlat) ||
    PLAIN_LIST_ITEM_RE.test(cleanedFlat)
  ) {
    return null;
  }

  const out: RawBlock[] = [];
  let paraBuffer: string[] = [];
  let foundHeadingSplit = false;
  let cursor = 0;

  const flushPara = (): void => {
    if (paraBuffer.length === 0) {
      return;
    }
    const joined = cleanSpokenText(paraBuffer.join(' '));
    paraBuffer = [];
    if (joined) {
      out.push({ kind: 'p', text: joined });
    }
  };

  while (cursor < cleanedFlat.length) {
    while (cursor < cleanedFlat.length && /\s/.test(cleanedFlat[cursor])) {
      cursor += 1;
    }
    if (cursor >= cleanedFlat.length) {
      break;
    }

    const windowEnd = Math.min(cleanedFlat.length, cursor + 85);
    let splitPoint = -1;
    let bodySentenceEnd = -1;

    for (let i = windowEnd - 1; i > cursor; i -= 1) {
      if (!/\s/.test(cleanedFlat[i])) {
        continue;
      }
      const headingCand = cleanedFlat.slice(cursor, i).trim();
      if (!isValidInlineHeadingCandidate(headingCand)) {
        continue;
      }
      let bodyStartIdx = i + 1;
      while (bodyStartIdx < cleanedFlat.length && /\s/.test(cleanedFlat[bodyStartIdx])) {
        bodyStartIdx += 1;
      }
      const rest = cleanedFlat.slice(bodyStartIdx);
      const firstWordMatch = rest.match(/^(\p{Lu}[\p{L}\p{N}'’-]*)\b/u);
      if (!firstWordMatch) {
        continue;
      }
      if (!INLINE_SENTENCE_OPENERS.has(firstWordMatch[1].toLowerCase())) {
        continue;
      }
      const nextEnd = findNextSentenceEnd(cleanedFlat, bodyStartIdx);
      if (nextEnd === -1) {
        continue;
      }
      const bodySentence = cleanedFlat.slice(bodyStartIdx, nextEnd).trim();
      const bodyWords = bodySentence.split(/\s+/).filter(Boolean);
      if (
        bodyWords.length >= 5 &&
        bodySentence.length >= 25 &&
        SENTENCE_END_PUNCT_RE.test(bodySentence)
      ) {
        splitPoint = i;
        bodySentenceEnd = nextEnd;
        break;
      }
    }

    if (splitPoint !== -1 && bodySentenceEnd !== -1) {
      foundHeadingSplit = true;
      flushPara();
      const headingText = cleanSpokenText(cleanedFlat.slice(cursor, splitPoint));
      if (headingText) {
        out.push({ kind: 'h2', headingLevel: 2, text: headingText });
      }
      let bodyStartIdx = splitPoint + 1;
      while (bodyStartIdx < cleanedFlat.length && /\s/.test(cleanedFlat[bodyStartIdx])) {
        bodyStartIdx += 1;
      }
      const bodySentence = cleanedFlat.slice(bodyStartIdx, bodySentenceEnd).trim();
      if (bodySentence) {
        paraBuffer.push(bodySentence);
      }
      cursor = bodySentenceEnd;
      continue;
    }

    const nextEnd = findNextSentenceEnd(cleanedFlat, cursor);
    if (nextEnd === -1) {
      paraBuffer.push(cleanedFlat.slice(cursor).trim());
      break;
    }
    paraBuffer.push(cleanedFlat.slice(cursor, nextEnd).trim());
    cursor = nextEnd;
  }

  flushPara();
  return foundHeadingSplit && out.length >= 2 ? out : null;
}

function shouldMergePlainLines(prevRaw: string, nextRaw: string): boolean {
  const prev = prevRaw.trim();
  const next = nextRaw.trim();
  if (!prev || !next) {
    return false;
  }
  if (/[,;\-—–(]$/.test(prev)) {
    return true;
  }
  if (/[.!?:;…]["'”’)\]]*$/.test(prev)) {
    return false;
  }
  if (/^[a-z\u00e0-\u00ff]/.test(next)) {
    return true;
  }
  return false;
}

export function splitPlainSelectionToBlocks(text: string): RawBlock[] {
  const normalized = text
    .replace(/\r\n?/g, '\n')
    .replace(/```[\s\S]*?```/g, '\n\n');

  if (!normalized.includes('\n')) {
    const flatBlocks = trySplitFlatSingleLineSelection(normalized);
    if (flatBlocks) {
      assignListIndices(flatBlocks);
      return flatBlocks;
    }
  }

  const blocks: RawBlock[] = [];
  const sectionSingleTitleIndices = new Set<number>();
  const sections = normalized.split(/\n\s*\n+/);

  for (const section of sections) {
    const lines = section.split('\n');
    const nonEmptyLines = lines.map((l) => l.trim()).filter(Boolean);
    const isSingleLineSection = nonEmptyLines.length === 1;
    let pendingLine: string | null = null;
    let pendingIsSingleLine = false;

    const flushPending = (): void => {
      if (pendingLine === null) {
        return;
      }
      const rawPending = pendingLine;
      const wasSingleLine = pendingIsSingleLine;
      const cleaned = cleanSpokenText(rawPending);
      pendingLine = null;
      pendingIsSingleLine = false;
      if (cleaned) {
        const idx = blocks.length;
        blocks.push({ kind: 'p', text: cleaned });
        if (
          isSingleLineSection &&
          wasSingleLine &&
          isTitleLikeLine(rawPending) &&
          !SENTENCE_END_PUNCT_RE.test(cleaned)
        ) {
          sectionSingleTitleIndices.add(idx);
        }
      }
    };

    const getLookaheadSentence = (startIdx: number): string => {
      let acc = lines[startIdx].trim();
      for (let j = startIdx + 1; j < lines.length; j += 1) {
        const nextTrimmed = lines[j].trim();
        if (
          !nextTrimmed ||
          PLAIN_HEADING_RE.test(nextTrimmed) ||
          PLAIN_BLOCKQUOTE_RE.test(nextTrimmed) ||
          PLAIN_LIST_ITEM_RE.test(nextTrimmed)
        ) {
          break;
        }
        if (shouldMergePlainLines(acc, nextTrimmed)) {
          acc = `${acc} ${nextTrimmed}`;
        } else {
          break;
        }
      }
      return acc;
    };

    for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
      const line = lines[lineIdx].trim();
      if (!line) {
        flushPending();
        continue;
      }

      const headingMatch = line.match(PLAIN_HEADING_RE);
      if (headingMatch) {
        flushPending();
        const level = headingMatch[1].length as 1 | 2 | 3 | 4 | 5 | 6;
        const cleaned = cleanSpokenText(headingMatch[2]);
        if (cleaned) {
          blocks.push({
            kind: `h${level}` as BlockKind,
            headingLevel: level,
            text: cleaned,
          });
        }
        continue;
      }

      const quoteMatch = line.match(PLAIN_BLOCKQUOTE_RE);
      if (quoteMatch) {
        flushPending();
        const cleaned = cleanSpokenText(quoteMatch[1]);
        if (cleaned) {
          blocks.push({ kind: 'blockquote', text: cleaned });
        }
        continue;
      }

      const listMatch = line.match(PLAIN_LIST_ITEM_RE);
      if (listMatch) {
        flushPending();
        const cleaned = cleanSpokenText(listMatch[1]);
        if (cleaned) {
          blocks.push({ kind: 'li', text: cleaned });
        }
        continue;
      }

      if (!cleanSpokenText(line)) {
        continue;
      }

      if (pendingLine === null) {
        pendingLine = line;
        pendingIsSingleLine = true;
      } else if (shouldMergePlainLines(pendingLine, line)) {
        pendingLine = `${pendingLine} ${line}`;
        pendingIsSingleLine = false;
      } else {
        if (pendingIsSingleLine && isTitleLikeLine(pendingLine)) {
          const fullFollowing = getLookaheadSentence(lineIdx);
          const followingWords = fullFollowing.split(/\s+/).filter(Boolean).length;
          if (
            /^\p{Lu}/u.test(fullFollowing) &&
            SENTENCE_END_PUNCT_RE.test(fullFollowing) &&
            (followingWords >= 4 || fullFollowing.length > pendingLine.length)
          ) {
            const cleanedHeading = cleanSpokenText(pendingLine);
            pendingLine = null;
            pendingIsSingleLine = false;
            if (cleanedHeading) {
              blocks.push({
                kind: 'h2',
                headingLevel: 2,
                text: cleanedHeading,
              });
            }
            pendingLine = line;
            pendingIsSingleLine = true;
            continue;
          }
        }
        flushPending();
        pendingLine = line;
        pendingIsSingleLine = true;
      }
    }

    flushPending();
  }

  for (const idx of sectionSingleTitleIndices) {
    const blk = blocks[idx];
    const nextBlk = blocks[idx + 1];
    if (!blk || !nextBlk || blk.kind !== 'p' || nextBlk.kind !== 'p') {
      continue;
    }
    const nextWords = nextBlk.text.split(/\s+/).filter(Boolean).length;
    if (
      /^\p{Lu}/u.test(nextBlk.text) &&
      SENTENCE_END_PUNCT_RE.test(nextBlk.text) &&
      nextWords >= 4
    ) {
      blocks[idx] = {
        kind: 'h2',
        headingLevel: 2,
        text: blk.text,
      };
    }
  }

  assignListIndices(blocks);
  return blocks;
}

function hasInferredHeadingDescendant(root: Element): boolean {
  for (const el of Array.from(root.querySelectorAll('*'))) {
    if (inferElementHeadingLevel(el) !== undefined) {
      return true;
    }
  }
  return false;
}

function isAllTextInsideBoldElement(node: Node, insideBold = false): boolean {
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
    if (!isAllTextInsideBoldElement(child, nextInsideBold)) {
      return false;
    }
  }
  return true;
}

function collectStandaloneBoldParagraphTexts(root: Element): Set<string> {
  const texts = new Set<string>();
  const pElements =
    root.tagName.toUpperCase() === 'P'
      ? [root]
      : Array.from(root.querySelectorAll('p'));
  for (const pEl of pElements) {
    if (!isAllTextInsideBoldElement(pEl)) {
      continue;
    }
    const cleaned = cleanSpokenText(pEl.textContent ?? '');
    const wordCount = cleaned.split(/\s+/).filter(Boolean).length;
    if (
      cleaned.length >= 2 &&
      cleaned.length <= 100 &&
      wordCount <= 14 &&
      !/[.,;]$/.test(cleaned)
    ) {
      texts.add(cleaned);
    }
  }
  return texts;
}

function readUnsemanticTextWithBreaks(node: Node): string {
  if (node.nodeType === 3 /* TEXT_NODE */) {
    return node.textContent ?? '';
  }
  if (node.nodeType !== 1 /* ELEMENT_NODE */) {
    return '';
  }
  const el = node as Element;
  const tag = el.tagName.toUpperCase();
  if (tag === 'BR') {
    return '\n';
  }
  const isBlock = NON_SEMANTIC_BLOCK_TAGS.has(tag) || tag === 'P';
  let inner = '';
  for (const child of Array.from(el.childNodes)) {
    inner += readUnsemanticTextWithBreaks(child);
  }
  return isBlock ? `\n\n${inner}\n\n` : inner;
}

function collectBlocksFromFragmentContainer(container: Element): RawBlock[] {
  const hasSemanticTags =
    container.querySelector(SEMANTIC_SELECTOR) !== null ||
    hasInferredHeadingDescendant(container);
  if (!hasSemanticTags) {
    // Single inline fragment or unsemantic wrapper: read text preserving div/br boundaries
    const parts: string[] = [];
    let current = '';
    for (const child of Array.from(container.childNodes)) {
      if (child.nodeType === 1 /* ELEMENT_NODE */) {
        const el = child as Element;
        const tag = el.tagName.toUpperCase();
        if (tag === 'BR') {
          current += '\n';
          continue;
        }
        if (NON_SEMANTIC_BLOCK_TAGS.has(tag)) {
          if (current.trim()) {
            parts.push(current);
            current = '';
          }
          const inner = readUnsemanticTextWithBreaks(el);
          if (inner.trim()) {
            parts.push(inner);
          }
          continue;
        }
      }
      current += child.textContent ?? '';
    }
    if (current.trim()) {
      parts.push(current);
    }
    return splitPlainSelectionToBlocks(parts.join('\n\n'));
  }

  // Container contains semantic blocks; walk children in order without dropping loose inline text
  const blocks: RawBlock[] = [];
  const boldHeadingCandidateIndices: number[] = [];
  let inlineBuffer = '';

  const flushInline = () => {
    if (!inlineBuffer.trim()) {
      inlineBuffer = '';
      return;
    }
    for (const blk of splitPlainSelectionToBlocks(inlineBuffer)) {
      blocks.push(blk);
    }
    inlineBuffer = '';
  };

  for (const child of Array.from(container.childNodes)) {
    if (child.nodeType === 3 /* TEXT_NODE */) {
      inlineBuffer += child.textContent ?? '';
      continue;
    }
    if (child.nodeType !== 1 /* ELEMENT_NODE */) {
      continue;
    }
    const el = child as Element;
    const tag = el.tagName.toUpperCase();
    const isSemanticSelf =
      el.matches(SEMANTIC_SELECTOR) || inferElementHeadingLevel(el) !== undefined;
    const hasSemanticDescendant =
      el.querySelector(SEMANTIC_SELECTOR) !== null ||
      hasInferredHeadingDescendant(el);
    if (isSemanticSelf || hasSemanticDescendant) {
      flushInline();
      const subBlocks = walkSemanticBlocks(el);
      const boldTexts = collectStandaloneBoldParagraphTexts(el);
      const baseIdx = blocks.length;
      for (let i = 0; i < subBlocks.length; i += 1) {
        const sub = subBlocks[i];
        blocks.push(sub);
        if (sub.kind === 'p' && boldTexts.has(sub.text)) {
          boldHeadingCandidateIndices.push(baseIdx + i);
        }
      }
    } else if (tag === 'BR') {
      inlineBuffer += '\n';
    } else if (NON_SEMANTIC_BLOCK_TAGS.has(tag)) {
      inlineBuffer += `\n\n${readUnsemanticTextWithBreaks(el)}\n\n`;
    } else {
      inlineBuffer += el.textContent ?? '';
    }
  }
  flushInline();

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

  assignListIndices(blocks);
  return blocks;
}

function findEnclosingHeading(
  node: Node,
): { element: Element; level: 1 | 2 | 3 | 4 | 5 | 6 } | null {
  let cur: Element | null =
    node.nodeType === 1 /* ELEMENT_NODE */
      ? (node as Element)
      : node.parentElement;
  const visited = new Set<Element>();
  while (cur && !visited.has(cur)) {
    visited.add(cur);
    const level = inferElementHeadingLevel(cur);
    if (level !== undefined) {
      return { element: cur, level };
    }
    const slotted = (cur as Element & { assignedSlot?: HTMLSlotElement | null })
      .assignedSlot;
    cur = slotted ?? cur.parentElement;
  }
  return null;
}

function rangeIntersectsShadowOrSlot(
  doc: Document,
  range: ComposedStaticRangeLike,
  startRoot: Node,
): boolean {
  if (
    startRoot !== doc &&
    startRoot.nodeType === 11 &&
    (startRoot as ShadowRoot).querySelector?.('slot') !== null
  ) {
    return true;
  }

  try {
    let liveRange: Range;
    if (typeof (range as unknown as Range).intersectsNode === 'function') {
      liveRange = range as unknown as Range;
    } else {
      liveRange = doc.createRange();
      liveRange.setStart(range.startContainer, range.startOffset);
      liveRange.setEnd(range.endContainer, range.endOffset);
    }
    const common = liveRange.commonAncestorContainer;
    if (common.nodeType === 1 && (common as Element).shadowRoot) {
      return true;
    }
    const queryRoot =
      common.nodeType === 1 || common.nodeType === 11
        ? (common as Element | ShadowRoot)
        : doc.body ?? doc.documentElement;
    if (!queryRoot) {
      return false;
    }
    for (const el of Array.from(queryRoot.querySelectorAll('*'))) {
      if (el.shadowRoot && liveRange.intersectsNode(el)) {
        return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

function extractBlocksFromRangeList(
  doc: Document,
  ranges: ComposedStaticRangeLike[],
): RawBlock[] {
  const blocks: RawBlock[] = [];

  for (const r of ranges) {
    if (!r || r.collapsed) {
      continue;
    }
    const startRoot = r.startContainer ? getNodeRoot(r.startContainer) : doc;
    const endRoot = r.endContainer ? getNodeRoot(r.endContainer) : doc;

    if (startRoot === endRoot) {
      try {
        let fragment: DocumentFragment | null = null;
        if (rangeIntersectsShadowOrSlot(doc, r, startRoot)) {
          const walkRoot =
            startRoot === doc ? doc.documentElement ?? doc.body : startRoot;
          if (walkRoot) {
            fragment = cloneComposedRangeSlice(walkRoot, r, doc);
          }
        }

        if (!fragment) {
          if (typeof (r as unknown as Range).cloneContents === 'function') {
            fragment = (r as unknown as Range).cloneContents();
          } else {
            const liveRange = doc.createRange();
            liveRange.setStart(r.startContainer, r.startOffset);
            liveRange.setEnd(r.endContainer, r.endOffset);
            if (liveRange.collapsed) {
              continue;
            }
            fragment = liveRange.cloneContents();
          }
        }

        const wrapper = doc.createElement('div');
        wrapper.appendChild(fragment);
        stripBoilerplateFromRoot(wrapper);
        let rangeBlocks = collectBlocksFromFragmentContainer(wrapper);

        if (
          rangeBlocks.length > 0 &&
          rangeBlocks.every((b) => b.kind === 'p')
        ) {
          const startHeading = findEnclosingHeading(r.startContainer);
          const endHeading = findEnclosingHeading(r.endContainer);
          if (
            startHeading &&
            endHeading &&
            startHeading.element === endHeading.element
          ) {
            const level = startHeading.level;
            const kind = `h${level}` as BlockKind;
            if (rangeBlocks.length === 1) {
              rangeBlocks = [
                {
                  kind,
                  headingLevel: level,
                  text: rangeBlocks[0].text,
                },
              ];
            } else {
              const joined = cleanSpokenText(
                rangeBlocks.map((b) => b.text).join(' '),
              );
              if (joined) {
                rangeBlocks = [
                  {
                    kind,
                    headingLevel: level,
                    text: joined,
                  },
                ];
              }
            }
          }
        }

        blocks.push(...rangeBlocks);
      } catch {
        // Ignore invalid range endpoints
      }
    } else {
      let rangeBlocks: RawBlock[] = [];
      const rootEl = doc.documentElement;
      if (rootEl) {
        const composedFragment = cloneComposedRangeSlice(rootEl, r, doc);
        if (composedFragment) {
          const wrapper = doc.createElement('div');
          wrapper.appendChild(composedFragment);
          stripBoilerplateFromRoot(wrapper);
          rangeBlocks = collectBlocksFromFragmentContainer(wrapper);
        }
      }
      if (rangeBlocks.length > 0) {
        blocks.push(...rangeBlocks);
      } else {
        const crossText = extractCrossRootRangeText(doc, r);
        if (crossText.trim().length > 0) {
          blocks.push(...splitPlainSelectionToBlocks(crossText));
        }
      }
    }
  }

  assignListIndices(blocks);
  return blocks;
}

function getRangesFromSelection(selection: Selection): ComposedStaticRangeLike[] {
  const ranges: ComposedStaticRangeLike[] = [];
  if (selection.rangeCount <= 0 || selection.isCollapsed) {
    return ranges;
  }
  for (let i = 0; i < selection.rangeCount; i += 1) {
    try {
      const range = selection.getRangeAt(i);
      if (range && !range.collapsed) {
        ranges.push(range);
      }
    } catch {
      // Ignore invalid range index
    }
  }
  return ranges;
}

function getSafeComposedRanges(
  selection: Selection | null | undefined,
  shadowRoots: ShadowRoot[],
): ComposedStaticRangeLike[] {
  if (!selection || shadowRoots.length === 0) {
    return [];
  }
  const composedSel = selection as Selection & SelectionLikeWithComposedRanges;
  if (typeof composedSel.getComposedRanges !== 'function') {
    return [];
  }
  try {
    const composed = composedSel.getComposedRanges({ shadowRoots });
    if (!Array.isArray(composed)) {
      return [];
    }
    return composed.filter((r) => Boolean(r) && !r.collapsed);
  } catch {
    return [];
  }
}

function extractDomSelectionBlocks(doc: Document): RawBlock[] {
  const selection = doc.defaultView?.getSelection() ?? null;
  const shadowRoots = collectOpenShadowRoots(doc);
  const stdRanges = selection ? getRangesFromSelection(selection) : [];
  const composedRanges = getSafeComposedRanges(selection, shadowRoots);

  const wrappedFormControl =
    getFormControlFromRanges(stdRanges) ??
    getFormControlFromRanges(composedRanges);
  if (wrappedFormControl) {
    const selected = getSelectedTextFromFormControl(wrappedFormControl);
    return selected ? splitPlainSelectionToBlocks(selected) : [];
  }

  // 1. Prefer composed shadow ranges when they reach into an open ShadowRoot
  const hasShadowEndpoint = composedRanges.some(
    (r) =>
      getNodeRoot(r.startContainer) !== doc || getNodeRoot(r.endContainer) !== doc,
  );
  if (hasShadowEndpoint) {
    const composedBlocks = extractBlocksFromRangeList(doc, composedRanges);
    if (composedBlocks.length > 0) {
      return composedBlocks;
    }
  }

  // 2. Standard DOM Selection ranges
  if (stdRanges.length > 0) {
    const stdBlocks = extractBlocksFromRangeList(doc, stdRanges);
    if (stdBlocks.length > 0) {
      return stdBlocks;
    }
  }

  // 3. Composed ranges even if endpoints weren't classified above (e.g. light-DOM fallback)
  if (composedRanges.length > 0) {
    const composedBlocks = extractBlocksFromRangeList(doc, composedRanges);
    if (composedBlocks.length > 0) {
      return composedBlocks;
    }
  }

  // 4. Open ShadowRoot.getSelection() (Chrome/Blink API) when top-level selection is collapsed/empty
  for (const sr of shadowRoots) {
    try {
      const srSel = (sr as ShadowRootWithSelection).getSelection?.() ?? null;
      if (!srSel) {
        continue;
      }
      const srRanges = getRangesFromSelection(srSel);
      if (srRanges.length > 0) {
        const srBlocks = extractBlocksFromRangeList(doc, srRanges);
        if (srBlocks.length > 0) {
          return srBlocks;
        }
      }
      const srText = srSel.toString?.() ?? '';
      if (srText.trim().length > 0) {
        const srPlainBlocks = splitPlainSelectionToBlocks(srText);
        if (srPlainBlocks.length > 0) {
          return srPlainBlocks;
        }
      }
    } catch {
      // Ignore inaccessible or broken shadow selection
    }
  }

  // 5. <textarea> and selectable <input> selections (light DOM & open shadow roots)
  const formSelection = findFormControlSelection(doc, shadowRoots);
  if (formSelection) {
    const formBlocks = splitPlainSelectionToBlocks(formSelection);
    if (formBlocks.length > 0) {
      return formBlocks;
    }
  }

  // 6. selection.toString() even when rangeCount === 0 or isCollapsed === true
  if (selection) {
    const selStr = selection.toString?.() ?? '';
    if (selStr.trim().length > 0) {
      const plainBlocks = splitPlainSelectionToBlocks(selStr);
      if (plainBlocks.length > 0) {
        return plainBlocks;
      }
    }
  }

  return [];
}

/**
 * Returns true when the document has a live light-DOM Selection range safe
 * to pass to page-highlighter.prepareSelectionSession.
 */
export function hasLiveLightDomSelectionRange(doc: Document): boolean {
  const sel = doc.defaultView?.getSelection();
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) {
    return false;
  }
  const selTextNonEmpty = (sel.toString?.() ?? '').trim().length > 0;
  for (let i = 0; i < sel.rangeCount; i += 1) {
    try {
      const range = sel.getRangeAt(i);
      if (!range || range.collapsed) {
        continue;
      }
      if (
        getNodeRoot(range.startContainer) !== doc ||
        getNodeRoot(range.endContainer) !== doc
      ) {
        continue;
      }
      if (getWrappedFormControl(range) !== null) {
        continue;
      }
      const rangeText = typeof range.toString === 'function' ? range.toString() : '';
      if (rangeText.trim().length > 0 || selTextNonEmpty) {
        return true;
      }
    } catch {
      // Ignore malformed range
    }
  }
  return false;
}

function splitComposedRangeToPerRootRanges(
  doc: Document,
  range: ComposedStaticRangeLike,
): Range[] {
  const startRoot = getNodeRoot(range.startContainer);
  const endRoot = getNodeRoot(range.endContainer);

  if (startRoot === endRoot && !rangeIntersectsShadowOrSlot(doc, range, startRoot)) {
    try {
      const liveRange = doc.createRange();
      liveRange.setStart(range.startContainer, range.startOffset);
      liveRange.setEnd(range.endContainer, range.endOffset);
      return liveRange.collapsed ? [] : [liveRange];
    } catch {
      return [];
    }
  }

  const rootEl =
    startRoot === endRoot && startRoot !== doc
      ? startRoot
      : doc.documentElement;
  if (!rootEl) {
    return [];
  }

  const perRootRuns: Array<{
    root: Node;
    startNode: Text;
    startOffset: number;
    endNode: Text;
    endOffset: number;
  }> = [];

  let started = false;
  let finished = false;

  const recordSlice = (textNode: Text, startOff: number, endOff: number): void => {
    if (endOff <= startOff) {
      return;
    }
    const root = getNodeRoot(textNode);
    const last = perRootRuns[perRootRuns.length - 1];
    const canExtend =
      last !== undefined &&
      last.root === root &&
      ((textNode === last.endNode && startOff >= last.endOffset) ||
        (last.endNode.compareDocumentPosition(textNode) & 4 /* DOCUMENT_POSITION_FOLLOWING */) !== 0);
    if (canExtend) {
      last.endNode = textNode;
      last.endOffset = endOff;
    } else {
      perRootRuns.push({
        root,
        startNode: textNode,
        startOffset: startOff,
        endNode: textNode,
        endOffset: endOff,
      });
    }
  };

  const visit = (node: Node, inSkippedSubtree = false): void => {
    if (finished) {
      return;
    }
    if (node.nodeType === 1 /* ELEMENT_NODE */) {
      const el = node as Element;
      const tag = el.tagName.toUpperCase();
      if (tag === 'HEAD' || CROSS_ROOT_SKIP_TAGS.has(tag)) {
        const hasEndpoint =
          containsNodeInComposedTree(el, range.startContainer) ||
          containsNodeInComposedTree(el, range.endContainer);
        if (!hasEndpoint) {
          return;
        }
        inSkippedSubtree = true;
      }
    }
    if (node.nodeType === 3 /* TEXT_NODE */) {
      const textNode = node as Text;
      const len = textNode.data.length;
      if (node === range.startContainer && node === range.endContainer) {
        started = true;
        finished = true;
        if (!inSkippedSubtree) {
          recordSlice(
            textNode,
            Math.max(0, Math.min(len, range.startOffset)),
            Math.max(0, Math.min(len, range.endOffset)),
          );
        }
        return;
      }
      if (node === range.startContainer) {
        started = true;
        if (!inSkippedSubtree) {
          recordSlice(textNode, Math.max(0, Math.min(len, range.startOffset)), len);
        }
        return;
      }
      if (node === range.endContainer) {
        if (started && !inSkippedSubtree) {
          recordSlice(textNode, 0, Math.max(0, Math.min(len, range.endOffset)));
        }
        finished = true;
        return;
      }
      if (started && !inSkippedSubtree) {
        recordSlice(textNode, 0, len);
      }
      return;
    }

    let children: Node[];
    if (node.nodeType === 1 /* ELEMENT_NODE */) {
      const el = node as Element;
      if (el.shadowRoot) {
        const isStartHost = node === range.startContainer;
        const isEndHost = node === range.endContainer;
        if (isStartHost && range.startOffset === 0) {
          started = true;
        }
        visit(el.shadowRoot, inSkippedSubtree);
        if (isEndHost) {
          finished = true;
        }
        return;
      }
      if (
        el.tagName.toUpperCase() === 'SLOT' &&
        typeof (el as HTMLSlotElement).assignedNodes === 'function'
      ) {
        const assigned = (el as HTMLSlotElement).assignedNodes({ flatten: true });
        children = assigned.length > 0 ? assigned : Array.from(el.childNodes);
      } else {
        children = Array.from(el.childNodes);
      }
    } else {
      children = Array.from(node.childNodes);
    }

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
      visit(children[i], inSkippedSubtree);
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

  visit(rootEl);

  const out: Range[] = [];
  for (const run of perRootRuns) {
    try {
      const r = doc.createRange();
      r.setStart(run.startNode, run.startOffset);
      r.setEnd(run.endNode, run.endOffset);
      if (!r.collapsed) {
        out.push(r);
      }
    } catch {
      // Ignore invalid per-root sub-range
    }
  }
  return out;
}

/**
 * Resolves live highlightable DOM Ranges across Light DOM, open ShadowRoot.getSelection(),
 * and Selection.getComposedRanges({ shadowRoots }), splitting cross-root selections into
 * per-root Range[] suitable for CSS.highlights.
 */
export function resolveHighlightableSelectionRanges(doc: Document): Range[] {
  const selection = doc.defaultView?.getSelection() ?? null;
  const shadowRoots = collectOpenShadowRoots(doc);
  const stdRanges = selection ? getRangesFromSelection(selection) : [];
  const composedRanges = getSafeComposedRanges(selection, shadowRoots);

  if (
    getFormControlFromRanges(stdRanges) !== null ||
    getFormControlFromRanges(composedRanges) !== null
  ) {
    return [];
  }

  const hasShadowEndpoint = composedRanges.some(
    (r) =>
      getNodeRoot(r.startContainer) !== doc || getNodeRoot(r.endContainer) !== doc,
  );
  if (hasShadowEndpoint) {
    const out: Range[] = [];
    for (const cr of composedRanges) {
      out.push(...splitComposedRangeToPerRootRanges(doc, cr));
    }
    if (out.length > 0) {
      return out;
    }
  }

  if (selection && stdRanges.length > 0) {
    const selTextNonEmpty = (selection.toString?.() ?? '').trim().length > 0;
    const lightRanges: Range[] = [];
    for (const r of stdRanges) {
      if (
        getNodeRoot(r.startContainer) !== doc ||
        getNodeRoot(r.endContainer) !== doc
      ) {
        continue;
      }
      if (getWrappedFormControl(r) !== null) {
        continue;
      }
      const rangeText =
        typeof (r as unknown as Range).toString === 'function'
          ? (r as unknown as Range).toString()
          : '';
      if (rangeText.trim().length > 0 || selTextNonEmpty) {
        try {
          if (rangeIntersectsShadowOrSlot(doc, r, doc)) {
            lightRanges.push(...splitComposedRangeToPerRootRanges(doc, r));
          } else if (typeof (r as unknown as Range).cloneRange === 'function') {
            lightRanges.push((r as unknown as Range).cloneRange());
          } else {
            const liveRange = doc.createRange();
            liveRange.setStart(r.startContainer, r.startOffset);
            liveRange.setEnd(r.endContainer, r.endOffset);
            if (!liveRange.collapsed) {
              lightRanges.push(liveRange);
            }
          }
        } catch {
          // Ignore invalid range
        }
      }
    }
    if (lightRanges.length > 0) {
      return lightRanges;
    }
  }

  if (composedRanges.length > 0) {
    const out: Range[] = [];
    for (const cr of composedRanges) {
      out.push(...splitComposedRangeToPerRootRanges(doc, cr));
    }
    if (out.length > 0) {
      return out;
    }
  }

  for (const sr of shadowRoots) {
    try {
      const srSel = (sr as ShadowRootWithSelection).getSelection?.() ?? null;
      if (!srSel) {
        continue;
      }
      const srRanges = getRangesFromSelection(srSel);
      if (srRanges.length > 0 && getFormControlFromRanges(srRanges) === null) {
        const out: Range[] = [];
        for (const r of srRanges) {
          out.push(...splitComposedRangeToPerRootRanges(doc, r));
        }
        if (out.length > 0) {
          return out;
        }
      }
    } catch {
      // Ignore inaccessible or broken shadow selection
    }
  }

  return [];
}

/**
 * Returns true when any readable selection exists in light DOM, open Shadow DOM,
 * or selectable form controls (<textarea> / selectable <input>).
 */
export function hasReadableSelection(doc: Document): boolean {
  return extractDomSelectionBlocks(doc).length > 0;
}

export function extractSelection(
  doc: Document,
  url: string,
  fallbackSelectionText?: string,
): { title: string; htmlLang?: string; blocks: RawBlock[] } {
  const htmlLang = doc.documentElement?.lang?.trim() || undefined;
  const title = cleanSpokenText(doc.title || '') || url;
  let blocks = extractDomSelectionBlocks(doc);

  if (blocks.length === 0 && fallbackSelectionText && fallbackSelectionText.trim().length > 0) {
    blocks = splitPlainSelectionToBlocks(fallbackSelectionText);
  }

  const result: { title: string; htmlLang?: string; blocks: RawBlock[] } = {
    title,
    blocks,
  };
  if (htmlLang) {
    result.htmlLang = htmlLang;
  }
  return result;
}
