import type { BlockKind, RawBlock } from '../shared/types.js';
import { assignListIndices, cleanSpokenText } from './noise-filter.js';

const HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*$/;
const LIST_ITEM_RE = /^(?:[-*+•◦▪]|\d+[.)])\s+(.+)$/;
const BLOCKQUOTE_RE = /^>\s?(.*)$/;

function isTitleLikeLine(line: string): boolean {
  const words = line.split(/\s+/).filter(Boolean);
  return (
    line.length >= 2 &&
    line.length <= 100 &&
    words.length <= 12 &&
    /^[\p{Lu}\d]/u.test(line) &&
    !/[.,;\-—–(]$/.test(line)
  );
}

function isBodyProseAfterTitle(prev: string, line: string): boolean {
  return (
    /^\p{Lu}/u.test(line) &&
    (line.length > prev.length || /[.!?]["'”’)\]]*$/.test(line))
  );
}

export function extractFromPlainText(
  text: string,
  title?: string,
): { title: string; blocks: RawBlock[] } {
  const normalized = (text ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/```[\s\S]*?```/g, '\n\n');

  const lines = normalized.split('\n');
  const blocks: RawBlock[] = [];

  let paragraphLines: string[] = [];
  let quoteLines: string[] = [];

  function flushParagraph(): void {
    if (paragraphLines.length === 0) {
      return;
    }
    const cleaned = cleanSpokenText(paragraphLines.join(' '));
    paragraphLines = [];
    if (cleaned) {
      blocks.push({ kind: 'p', text: cleaned });
    }
  }

  function flushQuote(): void {
    if (quoteLines.length === 0) {
      return;
    }
    const cleaned = cleanSpokenText(quoteLines.join(' '));
    quoteLines = [];
    if (cleaned) {
      blocks.push({ kind: 'blockquote', text: cleaned });
    }
  }

  for (const rawLine of lines) {
    const line = rawLine.trim();

    if (line.length === 0) {
      flushParagraph();
      flushQuote();
      continue;
    }

    const headingMatch = line.match(HEADING_RE);
    if (headingMatch) {
      flushParagraph();
      flushQuote();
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

    const quoteMatch = line.match(BLOCKQUOTE_RE);
    if (quoteMatch) {
      flushParagraph();
      if (quoteMatch[1].trim().length > 0) {
        quoteLines.push(quoteMatch[1].trim());
      }
      continue;
    }

    const listMatch = line.match(LIST_ITEM_RE);
    if (listMatch) {
      flushParagraph();
      flushQuote();
      const cleaned = cleanSpokenText(listMatch[1]);
      if (cleaned) {
        blocks.push({ kind: 'li', text: cleaned });
      }
      continue;
    }

    flushQuote();
    if (paragraphLines.length === 1) {
      const prev = paragraphLines[0];
      if (isTitleLikeLine(prev) && isBodyProseAfterTitle(prev, line)) {
        const cleanedHeading = cleanSpokenText(prev);
        paragraphLines = [];
        if (cleanedHeading) {
          blocks.push({
            kind: 'h2',
            headingLevel: 2,
            text: cleanedHeading,
          });
        }
      }
    }
    paragraphLines.push(line);
  }

  flushParagraph();
  flushQuote();
  assignListIndices(blocks);

  const cleanedTitle = title ? cleanSpokenText(title) : '';
  const firstHeading = blocks.find((b) => b.kind === 'h1')?.text ?? '';
  const resolvedTitle = cleanedTitle || firstHeading || 'Pasted Text';

  return {
    title: resolvedTitle,
    blocks,
  };
}
