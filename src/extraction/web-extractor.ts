import { Readability } from '@mozilla/readability';
import type { BlockKind, RawBlock } from '../shared/types.js';
import {
  BANNER_CLASS_ID_SELECTOR,
  BOILERPLATE_SELECTOR,
  PROTECTED_ANCESTOR_TAGS,
  cleanSpokenText,
  inferElementHeadingLevel,
  readInlineAndSubblockText,
  stripBoilerplateFromRoot,
  walkSemanticBlocks,
} from './noise-filter.js';

const BLOCK_DESCENDANT_SELECTOR =
  'h1, h2, h3, h4, h5, h6, p, blockquote, li, figcaption, ul, ol, div, section, article, table';
const SUB_HEADING_KINDS = new Set<BlockKind>(['h2', 'h3', 'h4', 'h5', 'h6']);
const MAX_SHADOW_DEPTH = 12;
const SHADOW_SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'TEMPLATE']);

function hasAnyOpenShadowRoot(doc: Document): boolean {
  const rootEl = doc.documentElement;
  if (!rootEl) {
    return false;
  }
  if (rootEl.shadowRoot) {
    return true;
  }
  for (const el of Array.from(rootEl.querySelectorAll('*'))) {
    if (el.shadowRoot) {
      return true;
    }
  }
  return false;
}

function isShadowBoilerplateElement(el: Element): boolean {
  if (el.matches(BOILERPLATE_SELECTOR)) {
    return true;
  }
  if (!el.matches(BANNER_CLASS_ID_SELECTOR)) {
    return false;
  }
  if (
    PROTECTED_ANCESTOR_TAGS.has(el.tagName.toUpperCase()) ||
    el.getAttribute('role') === 'main' ||
    el.querySelector('main, article, [role="main"]') !== null ||
    el.shadowRoot?.querySelector('main, article, [role="main"]') !== null
  ) {
    return false;
  }
  return true;
}

export function cloneDocumentWithOpenShadowDom(doc: Document): Document {
  if (!hasAnyOpenShadowRoot(doc) || !doc.documentElement) {
    return doc.cloneNode(true) as Document;
  }

  const outDoc = doc.implementation.createHTMLDocument(doc.title || '');
  while (outDoc.documentElement.firstChild) {
    outDoc.documentElement.firstChild.remove();
  }
  for (const attr of Array.from(doc.documentElement.attributes)) {
    outDoc.documentElement.setAttribute(attr.name, attr.value);
  }

  const cloneInto = (
    node: Node,
    targetParent: Node,
    shadowDepth: number,
    inShadow: boolean,
    hostElement: Element | null,
    usedLightNodes: Set<Node> | null,
    parentShadowDepth: number,
    parentInShadow: boolean,
    parentHostElement: Element | null,
    parentUsedLightNodes: Set<Node> | null,
  ): void => {
    if (node.nodeType === 3 /* TEXT_NODE */) {
      targetParent.appendChild(outDoc.createTextNode(node.textContent ?? ''));
      return;
    }
    if (node.nodeType !== 1 /* ELEMENT_NODE */) {
      return;
    }

    const el = node as Element;
    const tag = el.tagName.toUpperCase();
    if (inShadow && SHADOW_SKIP_TAGS.has(tag)) {
      return;
    }

    if (inShadow && tag === 'SLOT') {
      let slottedNodes: Node[] = [];
      if (typeof (el as HTMLSlotElement).assignedNodes === 'function') {
        try {
          slottedNodes = (el as HTMLSlotElement).assignedNodes({ flatten: true });
        } catch {
          slottedNodes = [];
        }
      }

      if (slottedNodes.length > 0 && usedLightNodes) {
        for (const sn of slottedNodes) {
          usedLightNodes.add(sn);
        }
      } else if (hostElement) {
        const slotName = el.getAttribute('name') ?? '';
        const candidates = Array.from(hostElement.childNodes).filter((c) => {
          if (usedLightNodes?.has(c)) {
            return false;
          }
          if (slotName) {
            return c.nodeType === 1 && (c as Element).getAttribute('slot') === slotName;
          }
          if (c.nodeType === 1) {
            return !(c as Element).getAttribute('slot');
          }
          return c.nodeType === 3 && (c.textContent ?? '').trim().length > 0;
        });
        if (candidates.length > 0) {
          slottedNodes = candidates;
          if (usedLightNodes) {
            for (const c of candidates) {
              usedLightNodes.add(c);
            }
          }
        }
      }

      if (slottedNodes.length > 0) {
        for (const sn of slottedNodes) {
          cloneInto(
            sn,
            targetParent,
            parentShadowDepth,
            parentInShadow,
            parentHostElement,
            parentUsedLightNodes,
            parentShadowDepth,
            parentInShadow,
            parentHostElement,
            parentUsedLightNodes,
          );
        }
      } else {
        for (const fallbackChild of Array.from(el.childNodes)) {
          cloneInto(
            fallbackChild,
            targetParent,
            shadowDepth,
            inShadow,
            hostElement,
            usedLightNodes,
            parentShadowDepth,
            parentInShadow,
            parentHostElement,
            parentUsedLightNodes,
          );
        }
      }
      return;
    }

    const clonedEl = outDoc.importNode(el, false);
    targetParent.appendChild(clonedEl);

    if (
      el.shadowRoot &&
      shadowDepth < MAX_SHADOW_DEPTH &&
      !isShadowBoilerplateElement(el)
    ) {
      const hostUsedLightNodes = new Set<Node>();
      for (const shadowChild of Array.from(el.shadowRoot.childNodes)) {
        cloneInto(
          shadowChild,
          clonedEl,
          shadowDepth + 1,
          true,
          el,
          hostUsedLightNodes,
          shadowDepth,
          inShadow,
          hostElement,
          usedLightNodes,
        );
      }
      return;
    }

    for (const child of Array.from(el.childNodes)) {
      cloneInto(
        child,
        clonedEl,
        shadowDepth,
        inShadow,
        hostElement,
        usedLightNodes,
        parentShadowDepth,
        parentInShadow,
        parentHostElement,
        parentUsedLightNodes,
      );
    }
  };

  for (const child of Array.from(doc.documentElement.childNodes)) {
    cloneInto(
      child,
      outDoc.documentElement,
      0,
      false,
      null,
      null,
      0,
      false,
      null,
      null,
    );
  }

  return outDoc;
}

export function normalizeHeadingsForReadability(root: Document | Element): void {
  const ownerDoc = root.nodeType === 9 ? (root as Document) : root.ownerDocument;
  if (!ownerDoc) {
    return;
  }

  const allElements = Array.from(root.querySelectorAll('*'));
  for (const el of allElements) {
    if (!el.isConnected && !root.contains(el)) {
      continue;
    }
    if (/^H[1-6]$/i.test(el.tagName)) {
      continue;
    }
    const level = inferElementHeadingLevel(el);
    if (level === undefined) {
      continue;
    }
    const text = cleanSpokenText(readInlineAndSubblockText(el));
    if (!text) {
      continue;
    }
    const headingEl = ownerDoc.createElement(`h${level}`);
    headingEl.textContent = text;
    el.replaceWith(headingEl);
  }

  const headings = Array.from(root.querySelectorAll('h1, h2, h3, h4, h5, h6'));
  for (const h of headings) {
    if (h.querySelector('div, p, section, article, ul, ol, table') !== null) {
      const text = cleanSpokenText(readInlineAndSubblockText(h));
      if (text) {
        h.textContent = text;
      }
    }
  }
}

function extractLeafDivBlocks(root: Element): RawBlock[] {
  const blocks: RawBlock[] = [];
  const seen = new Set<string>();
  const candidates = Array.from(root.querySelectorAll('div, section, td, article, main'));
  if (candidates.length === 0) {
    candidates.push(root);
  }

  for (const el of candidates) {
    if (el.querySelector(BLOCK_DESCENDANT_SELECTOR) !== null) {
      continue;
    }
    const headingLevel = inferElementHeadingLevel(el);
    const raw = el.textContent ?? '';
    const parts = raw
      .replace(/\r\n?/g, '\n')
      .split(/\n\s*\n+/)
      .map((part) => cleanSpokenText(part))
      .filter((part) => part.length > 0);

    for (const part of parts) {
      if (!seen.has(part)) {
        seen.add(part);
        if (headingLevel !== undefined) {
          blocks.push({
            kind: `h${headingLevel}` as BlockKind,
            headingLevel,
            text: part,
          });
        } else {
          blocks.push({ kind: 'p', text: part });
        }
      }
    }
  }

  if (blocks.length === 0) {
    const whole = cleanSpokenText(root.textContent ?? '');
    if (whole) {
      blocks.push({ kind: 'p', text: whole });
    }
  }

  return blocks;
}

function chooseFallbackRoot(doc: Document): {
  root: Element | null;
  isSemanticLandmark: boolean;
} {
  const mainEl = doc.querySelector('main');
  if (mainEl && cleanSpokenText(mainEl.textContent ?? '').length > 0) {
    return { root: mainEl, isSemanticLandmark: true };
  }
  const roleMainEl = doc.querySelector('[role="main"]');
  if (roleMainEl && cleanSpokenText(roleMainEl.textContent ?? '').length > 0) {
    return { root: roleMainEl, isSemanticLandmark: true };
  }
  const articles = Array.from(doc.querySelectorAll('article'));
  if (articles.length === 1 && cleanSpokenText(articles[0].textContent ?? '').length > 0) {
    return { root: articles[0], isSemanticLandmark: true };
  }
  const devsiteEl = doc.querySelector('article.devsite-article, .devsite-article-body');
  if (devsiteEl && cleanSpokenText(devsiteEl.textContent ?? '').length > 0) {
    return { root: devsiteEl, isSemanticLandmark: true };
  }
  return { root: doc.body ?? doc.documentElement, isSemanticLandmark: false };
}

function countProseChars(blocks: RawBlock[]): number {
  return blocks
    .filter((b) => b.kind !== 'h1')
    .reduce((sum, b) => sum + b.text.length, 0);
}

function getDomParser(doc: Document): typeof DOMParser {
  const Parser = doc.defaultView?.DOMParser ?? globalThis.DOMParser;
  if (!Parser) {
    throw new Error('DOMParser is unavailable in the current environment.');
  }
  return Parser;
}

export function extractWebArticle(
  doc: Document,
  url: string,
): { title: string; byline?: string; htmlLang?: string; blocks: RawBlock[] } {
  const htmlLang = doc.documentElement?.lang?.trim() || undefined;
  const fallbackTitle = cleanSpokenText(doc.title || '') || url;

  // Clone (flattening open Shadow DOM) and strip boilerplate on detached DOM; never mutate live document
  const cleanDoc = cloneDocumentWithOpenShadowDom(doc);
  stripBoilerplateFromRoot(cleanDoc);
  normalizeHeadingsForReadability(cleanDoc);

  const sourceH1El = cleanDoc.querySelector('h1');
  const sourceH1Text = sourceH1El ? cleanSpokenText(sourceH1El.textContent ?? '') : '';

  let article: ReturnType<Readability<string>['parse']> = null;
  try {
    const readabilityDoc = cleanDoc.cloneNode(true) as Document;
    article = new Readability(readabilityDoc).parse();
  } catch {
    article = null;
  }

  let title = fallbackTitle;
  let byline: string | undefined;
  let blocks: RawBlock[] = [];

  if (article && article.content) {
    const cleanedArticleTitle = cleanSpokenText(article.title || '');
    if (cleanedArticleTitle) {
      title = cleanedArticleTitle;
    }
    const cleanedByline = cleanSpokenText(article.byline || '');
    if (cleanedByline) {
      byline = cleanedByline;
    }

    const Parser = getDomParser(doc);
    const parsedContent = new Parser().parseFromString(article.content, 'text/html');
    stripBoilerplateFromRoot(parsedContent);
    const contentRoot = parsedContent.body ?? parsedContent.documentElement;
    if (contentRoot) {
      blocks = walkSemanticBlocks(contentRoot);
    }

    // Readability either removes an <h1> matching article.title or demotes body <h1> -> <h2>
    if (!blocks.some((b) => b.kind === 'h1') && blocks.length > 0) {
      if (sourceH1Text && blocks[0].kind === 'h2' && blocks[0].text === sourceH1Text) {
        blocks[0] = {
          kind: 'h1',
          headingLevel: 1,
          text: sourceH1Text,
        };
      } else if (sourceH1Text) {
        blocks.unshift({
          kind: 'h1',
          headingLevel: 1,
          text: sourceH1Text,
        });
      } else if (cleanedArticleTitle) {
        blocks.unshift({
          kind: 'h1',
          headingLevel: 1,
          text: cleanedArticleTitle,
        });
      }
    }
  }

  const { root: fallbackRoot, isSemanticLandmark } = chooseFallbackRoot(cleanDoc);
  if (fallbackRoot) {
    let fallbackBlocks = walkSemanticBlocks(fallbackRoot);
    if (fallbackBlocks.length === 0) {
      fallbackBlocks = extractLeafDivBlocks(fallbackRoot);
    }

    const readabilityProseChars = countProseChars(blocks);
    const fallbackProseChars = countProseChars(fallbackBlocks);
    const readabilitySubHeadings = blocks.filter((b) =>
      SUB_HEADING_KINDS.has(b.kind),
    ).length;
    const fallbackSubHeadings = fallbackBlocks.filter((b) =>
      SUB_HEADING_KINDS.has(b.kind),
    ).length;
    const lostSemanticHeadings =
      isSemanticLandmark &&
      fallbackSubHeadings > readabilitySubHeadings &&
      fallbackProseChars >= readabilityProseChars * 0.85 &&
      fallbackProseChars <= Math.max(readabilityProseChars * 1.4, readabilityProseChars + 400);

    const shouldUseFallback =
      (blocks.length < 2 && fallbackBlocks.length > blocks.length) ||
      (isSemanticLandmark &&
        fallbackBlocks.length > blocks.length &&
        (fallbackProseChars > readabilityProseChars * 1.5 ||
          fallbackBlocks.length >= blocks.length * 2)) ||
      (!isSemanticLandmark &&
        readabilityProseChars < 250 &&
        fallbackBlocks.length >= blocks.length + 2 &&
        fallbackProseChars > readabilityProseChars * 2) ||
      lostSemanticHeadings;

    if (shouldUseFallback) {
      blocks = fallbackBlocks;
      if (sourceH1Text && !blocks.some((b) => b.kind === 'h1') && blocks.length > 0) {
        blocks.unshift({
          kind: 'h1',
          headingLevel: 1,
          text: sourceH1Text,
        });
      }
    }
  }

  const result: {
    title: string;
    byline?: string;
    htmlLang?: string;
    blocks: RawBlock[];
  } = {
    title,
    blocks,
  };

  if (byline) {
    result.byline = byline;
  }
  if (htmlLang) {
    result.htmlLang = htmlLang;
  }

  return result;
}
