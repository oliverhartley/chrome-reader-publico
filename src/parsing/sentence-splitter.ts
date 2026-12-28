import { MAX_CHUNK_CHARS } from '../shared/constants.js';

const ALWAYS_MERGE_ABBREVIATIONS = new Set([
  // Titles & honorifics (multilingual)
  'mr.',
  'mrs.',
  'ms.',
  'mx.',
  'dr.',
  'prof.',
  'rev.',
  'gen.',
  'col.',
  'lt.',
  'sgt.',
  'capt.',
  'sr.',
  'jr.',
  'st.',
  'm.',
  'mme.',
  'mlle.',
  'sra.',
  'srta.',
  'hr.',
  'fr.',
  // Latin, academic, editorial, German, Spanish
  'e.g.',
  'i.e.',
  'vs.',
  'v.',
  'cf.',
  'viz.',
  'ca.',
  'approx.',
  'fig.',
  'figs.',
  'eq.',
  'eqs.',
  'vol.',
  'nos.',
  'ch.',
  'sec.',
  'p.',
  'pp.',
  'ed.',
  'eds.',
  'trans.',
  'p.ej.',
  'z.b.',
  'd.h.',
  'u.a.',
  'bzw.',
  'nr.',
  's.',
  'abb.',
  'gl.',
  // Orgs & dotted regions
  'inc.',
  'ltd.',
  'corp.',
  'co.',
  'u.s.',
  'u.k.',
  'e.u.',
]);

const CASE_OR_REF_ABBREVIATIONS = new Set(['no.', 'art.']);

const CONTINUATION_ONLY_ABBREVIATIONS = new Set([
  'etc.',
  'al.',
  'et al.',
  'a.m.',
  'p.m.',
]);

const MONTH_ABBREVIATIONS = new Set([
  'jan.',
  'feb.',
  'mar.',
  'apr.',
  'aug.',
  'sept.',
  'sep.',
  'oct.',
  'nov.',
  'dec.',
]);

const CLAUSE_PUNCT_SET = new Set([';', ':', '—', '–', ',', '、', '；', '：']);

function createSegmenter(
  lang: string | undefined,
  granularity: 'sentence' | 'word' | 'grapheme',
): Intl.Segmenter {
  const candidate = typeof lang === 'string' ? lang.trim() : '';
  if (candidate) {
    try {
      return new Intl.Segmenter(candidate, { granularity });
    } catch {
      // Fallback to English segmenter when tag is invalid or unsupported.
    }
  }
  return new Intl.Segmenter('en', { granularity });
}

function extractRawTrailingToken(text: string): string {
  const match = text.match(/(?:^|[\s(\["'“‘—–\-/,;:])([^\s(\["'“‘—–\-/,;:]+)$/);
  return match ? match[1] : '';
}

function isContinuationStart(nextTrimmed: string): boolean {
  // Lowercase letter, digit, comma/semicolon/closing paren/bracket/quote
  return /^[\p{Ll}\d,;:)\]"'”’—–\-(\[]/u.test(nextTrimmed);
}

function isDigitOrContinuationStart(nextTrimmed: string): boolean {
  return /^(?:\d|\p{Ll}|[,;:)\]"'”’(\[])/u.test(nextTrimmed);
}

function shouldMergeSegments(prev: string, next: string): boolean {
  const prevTrimmed = prev.trimEnd();
  const nextTrimmed = next.trimStart();
  if (!prevTrimmed || !nextTrimmed) {
    return false;
  }

  // Never split mid-decimal or mid-version when there is no whitespace between segments.
  const hasGapWhitespace = prev !== prevTrimmed || next !== nextTrimmed;
  if (!hasGapWhitespace && /\d\.$/.test(prevTrimmed) && /^\d/.test(nextTrimmed)) {
    return true;
  }

  // Ellipses followed by lowercase continuation (or opening quote + lowercase).
  if (
    /(?:\.\.\.|…)$/.test(prevTrimmed) &&
    /^['"”’)\]]*\s*\p{Ll}/u.test(nextTrimmed)
  ) {
    return true;
  }

  // Single uppercase letter initial (e.g. "J. R. R. Tolkien", "A. Smith", "John F. Kennedy").
  if (
    /(?:^|[\s(\["'“‘\-/])\p{Lu}\.$/u.test(prevTrimmed) &&
    /^(?:\p{L}|\d)/u.test(nextTrimmed)
  ) {
    return true;
  }

  // Adjacent initials without spaces (e.g. "J.R.R. Tolkien", "U.S. Policy").
  if (/(?:\p{Lu}\.){2,}$/u.test(prevTrimmed) && /^(?:\p{L}|\d)/u.test(nextTrimmed)) {
    return true;
  }

  // Multi-word "et al."
  if (/\bet\s+al\.$/i.test(prevTrimmed) && isDigitOrContinuationStart(nextTrimmed)) {
    return true;
  }

  const rawTrailingToken = extractRawTrailingToken(prevTrimmed);
  const trailingToken = rawTrailingToken.toLowerCase();
  if (!trailingToken) {
    return false;
  }

  if (ALWAYS_MERGE_ABBREVIATIONS.has(trailingToken)) {
    return true;
  }

  if (CASE_OR_REF_ABBREVIATIONS.has(trailingToken)) {
    return /^\p{Lu}/u.test(rawTrailingToken) || isDigitOrContinuationStart(nextTrimmed);
  }

  if (MONTH_ABBREVIATIONS.has(trailingToken)) {
    return isDigitOrContinuationStart(nextTrimmed);
  }

  if (CONTINUATION_ONLY_ABBREVIATIONS.has(trailingToken)) {
    return isContinuationStart(nextTrimmed);
  }

  return false;
}

function findBestClauseSplitIndex(text: string): number {
  const midpoint = text.length / 2;
  const minSide = Math.min(12, Math.floor(text.length / 4));
  let bestBalancedIdx = -1;
  let bestBalancedDist = Number.POSITIVE_INFINITY;
  let bestAnyIdx = -1;
  let bestAnyDist = Number.POSITIVE_INFINITY;

  for (let i = 0; i < text.length - 1; i += 1) {
    const ch = text[i];
    if (!CLAUSE_PUNCT_SET.has(ch)) {
      continue;
    }

    const prevCh = i > 0 ? text[i - 1] : '';
    const nextCh = text[i + 1];

    // Do not split inside formatted numbers (1,000) or times/ratios (12:30).
    if ((ch === ',' || ch === ':') && /\d/.test(prevCh) && /\d/.test(nextCh)) {
      continue;
    }

    // Do not split between paired punctuation like ", —" before the end of the marker.
    if (CLAUSE_PUNCT_SET.has(nextCh)) {
      continue;
    }

    const leftLen = text.slice(0, i + 1).trim().length;
    const rightLen = text.slice(i + 1).trim().length;
    if (leftLen === 0 || rightLen === 0) {
      continue;
    }

    const dist = Math.abs(i + 1 - midpoint);
    if (leftLen >= minSide && rightLen >= minSide && dist < bestBalancedDist) {
      bestBalancedDist = dist;
      bestBalancedIdx = i;
    }
    if (dist < bestAnyDist) {
      bestAnyDist = dist;
      bestAnyIdx = i;
    }
  }

  return bestBalancedIdx !== -1 ? bestBalancedIdx : bestAnyIdx;
}

function hardSliceCodeUnits(text: string, maxLen: number): string[] {
  const out: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(text.length, start + maxLen);
    if (end < text.length) {
      const lastCode = text.charCodeAt(end - 1);
      const nextCode = text.charCodeAt(end);
      if (
        lastCode >= 0xd800 &&
        lastCode <= 0xdbff &&
        nextCode >= 0xdc00 &&
        nextCode <= 0xdfff &&
        end - 1 > start
      ) {
        end -= 1;
      }
    }
    const slice = text.slice(start, end).trim();
    if (slice.length > 0) {
      out.push(slice);
    }
    start = end;
  }
  return out;
}

function splitByWordAndGrapheme(text: string, lang?: string): string[] {
  const wordSegmenter = createSegmenter(lang, 'word');
  const graphemeSegmenter = createSegmenter(lang, 'grapheme');
  const chunks: string[] = [];
  let current = '';

  const flushCurrent = (): void => {
    const trimmed = current.trim();
    if (trimmed.length > 0) {
      chunks.push(trimmed);
    }
    current = '';
  };

  for (const { segment } of wordSegmenter.segment(text)) {
    if (current.length === 0 && /^\s+$/.test(segment)) {
      continue;
    }

    const candidate = current + segment;
    if (candidate.trimEnd().length <= MAX_CHUNK_CHARS) {
      current = candidate;
      continue;
    }

    flushCurrent();

    const trimmedSeg = segment.trimStart();
    if (trimmedSeg.length === 0) {
      continue;
    }

    if (trimmedSeg.length <= MAX_CHUNK_CHARS) {
      current = trimmedSeg;
      continue;
    }

    // Single token exceeds MAX_CHUNK_CHARS: split cleanly on grapheme boundaries.
    let graphemeChunk = '';
    for (const { segment: grapheme } of graphemeSegmenter.segment(trimmedSeg)) {
      if (grapheme.length > MAX_CHUNK_CHARS) {
        if (graphemeChunk.trim().length > 0) {
          chunks.push(graphemeChunk.trim());
        }
        graphemeChunk = '';
        const slices = hardSliceCodeUnits(grapheme, MAX_CHUNK_CHARS);
        for (let sIdx = 0; sIdx < slices.length - 1; sIdx += 1) {
          chunks.push(slices[sIdx]);
        }
        if (slices.length > 0) {
          graphemeChunk = slices[slices.length - 1];
        }
        continue;
      }

      if (graphemeChunk.length + grapheme.length <= MAX_CHUNK_CHARS) {
        graphemeChunk += grapheme;
      } else {
        if (graphemeChunk.trim().length > 0) {
          chunks.push(graphemeChunk.trim());
        }
        graphemeChunk = grapheme;
      }
    }
    if (graphemeChunk.trim().length > 0) {
      current = graphemeChunk;
    }
  }

  flushCurrent();
  return chunks;
}

function splitOverlongSentence(sentence: string, lang?: string): string[] {
  const trimmed = sentence.trim();
  if (trimmed.length === 0) {
    return [];
  }
  if (trimmed.length <= MAX_CHUNK_CHARS) {
    return [trimmed];
  }

  const splitIdx = findBestClauseSplitIndex(trimmed);
  if (splitIdx !== -1) {
    const left = trimmed.slice(0, splitIdx + 1).trim();
    const right = trimmed.slice(splitIdx + 1).trim();
    if (
      left.length > 0 &&
      right.length > 0 &&
      left.length < trimmed.length &&
      right.length < trimmed.length
    ) {
      return [
        ...splitOverlongSentence(left, lang),
        ...splitOverlongSentence(right, lang),
      ];
    }
  }

  return splitByWordAndGrapheme(trimmed, lang);
}

/**
 * Splits text into clean spoken sentences/clauses guarded against common
 * multilingual abbreviations, initials, decimals, ellipses, and chunks > 260 chars.
 */
export function splitSentences(text: string, lang?: string): string[] {
  if (typeof text !== 'string') {
    return [];
  }

  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized.length === 0) {
    return [];
  }

  const segmenter = createSegmenter(lang, 'sentence');
  const rawSegments = [...segmenter.segment(normalized)]
    .map((entry) => entry.segment)
    .filter((segment) => segment.length > 0);

  const merged: string[] = [];
  for (const segment of rawSegments) {
    if (merged.length > 0 && shouldMergeSegments(merged[merged.length - 1], segment)) {
      merged[merged.length - 1] += segment;
    } else {
      merged.push(segment);
    }
  }

  const result: string[] = [];
  for (const segment of merged) {
    const pieces = splitOverlongSentence(segment, lang);
    for (const piece of pieces) {
      if (piece.length > 0) {
        result.push(piece);
      }
    }
  }

  return result;
}
