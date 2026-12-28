import { normalizeBcp47 } from '../language/language-detector.js';
import type {
  BlockKind,
  DocumentModel,
  LanguageDetectionResult,
  OutlineItem,
  ProsodySpec,
  RawBlock,
  SemanticBlock,
  SourceType,
  SpeechChunk,
} from '../shared/types.js';
import { splitSentences } from './sentence-splitter.js';

const BASE_WPM = 155;
const MS_PER_WORD_AT_1X = 60_000 / BASE_WPM;
const CJK_CHARS_PER_WORD = 5.5;

const NON_SPACE_SCRIPT_CHAR_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/gu;

export interface ProsodyOptions {
  text?: string;
  isBlockEnd?: boolean;
  isListEnd?: boolean;
}

export interface BuildDocumentModelInput {
  docId: string;
  title: string;
  url: string;
  sourceType: SourceType;
  byline?: string;
  blocks: RawBlock[];
  primaryLanguage: LanguageDetectionResult;
  blockLanguages?: Record<string, string>;
}

/**
 * Returns the structure-aware ProsodySpec for a chunk given its BlockKind and
 * position/punctuation metadata.
 */
export function getProsodyForChunk(
  kind: BlockKind,
  options: ProsodyOptions = {},
): ProsodySpec {
  const text = (options.text ?? '').trimEnd();
  const isBlockEnd = Boolean(options.isBlockEnd);
  const isListEnd = Boolean(options.isListEnd);

  switch (kind) {
    case 'h1':
      return {
        pauseBeforeMs: 250,
        pauseAfterMs: 700,
        rateMultiplier: 0.92,
        pitchSemitones: 1.0,
        emphasis: 'strong',
      };
    case 'h2':
      return {
        pauseBeforeMs: 200,
        pauseAfterMs: 550,
        rateMultiplier: 0.94,
        pitchSemitones: 0.6,
        emphasis: 'moderate',
      };
    case 'h3':
      return {
        pauseBeforeMs: 180,
        pauseAfterMs: 500,
        rateMultiplier: 0.96,
        pitchSemitones: 0.4,
        emphasis: 'moderate',
      };
    case 'h4':
    case 'h5':
    case 'h6':
      return {
        pauseBeforeMs: 150,
        pauseAfterMs: 450,
        rateMultiplier: 0.97,
        pitchSemitones: 0.25,
        emphasis: 'moderate',
      };
    case 'blockquote':
      return {
        pauseBeforeMs: 250,
        pauseAfterMs: isBlockEnd ? 480 : 180,
        rateMultiplier: 0.95,
        pitchSemitones: -0.5,
        emphasis: 'none',
      };
    case 'li':
      return {
        pauseBeforeMs: 100,
        pauseAfterMs: isBlockEnd ? (isListEnd ? 420 : 320) : 140,
        rateMultiplier: 0.98,
        pitchSemitones: 0.0,
        emphasis: 'none',
      };
    case 'figcaption':
      return {
        pauseBeforeMs: 180,
        pauseAfterMs: isBlockEnd ? 420 : 160,
        rateMultiplier: 0.96,
        pitchSemitones: -0.3,
        emphasis: 'none',
      };
    case 'p':
    default: {
      let pauseAfterMs = 140;
      if (isBlockEnd) {
        pauseAfterMs = 420;
      } else if (/[?!]["'”’)\]]*$/.test(text)) {
        pauseAfterMs = 200;
      } else if (/[:;]["'”’)\]]*$/.test(text)) {
        pauseAfterMs = 180;
      }
      return {
        pauseBeforeMs: 0,
        pauseAfterMs,
        rateMultiplier: 1.0,
        pitchSemitones: 0.0,
        emphasis: 'none',
      };
    }
  }
}

function escapeXml(text: string): string {
  return text
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function formatPitchSemitones(semitones: number): string {
  if (!Number.isFinite(semitones) || semitones === 0) {
    return '0st';
  }
  const sign = semitones > 0 ? '+' : '-';
  const abs = Math.abs(semitones);
  const formatted = Number.isInteger(abs)
    ? abs.toFixed(1)
    : String(Number(abs.toFixed(2)));
  return `${sign}${formatted}st`;
}

/**
 * Generates safe XML-escaped SSML for Cloud TTS without `rate` (so player speed
 * and prosody.rateMultiplier are applied uniformly without double-scaling), and
 * gates <emphasis> on opts.includeEmphasis === true.
 */
export function buildChunkSsml(
  text: string,
  prosody: ProsodySpec,
  opts?: { includeEmphasis?: boolean },
): string {
  const escaped = escapeXml(text);
  const pitchAttr = formatPitchSemitones(prosody.pitchSemitones);
  const useEmphasis =
    opts?.includeEmphasis === true && prosody.emphasis !== 'none';

  const inner = useEmphasis
    ? `<emphasis level="${prosody.emphasis}">${escaped}</emphasis>`
    : escaped;

  return `<speak><prosody pitch="${pitchAttr}">${inner}</prosody></speak>`;
}

function parseHeadingLevel(
  kind: BlockKind,
  explicitLevel?: 1 | 2 | 3 | 4 | 5 | 6,
): 1 | 2 | 3 | 4 | 5 | 6 | undefined {
  if (explicitLevel !== undefined) {
    return explicitLevel;
  }
  switch (kind) {
    case 'h1':
      return 1;
    case 'h2':
      return 2;
    case 'h3':
      return 3;
    case 'h4':
      return 4;
    case 'h5':
      return 5;
    case 'h6':
      return 6;
    default:
      return undefined;
  }
}

function estimateWordCountAndDurationMs(
  text: string,
  prosody: ProsodySpec,
): { wordCount: number; estimatedDurationMs: number } {
  const trimmed = text.trim();
  if (!trimmed) {
    return {
      wordCount: 0,
      estimatedDurationMs: prosody.pauseBeforeMs + prosody.pauseAfterMs,
    };
  }

  const tokens = trimmed.split(/\s+/).filter(Boolean);
  const nonSpaceMatches = trimmed.match(NON_SPACE_SCRIPT_CHAR_RE);
  const nonSpaceChars = nonSpaceMatches ? nonSpaceMatches.length : 0;

  let wordCount: number;
  if (nonSpaceChars > 0) {
    let spacedOtherWords = 0;
    for (const token of tokens) {
      const stripped = token.replace(NON_SPACE_SCRIPT_CHAR_RE, '');
      if (stripped.length > 0 && /[\p{L}\p{N}]/u.test(stripped)) {
        spacedOtherWords += 1;
      }
    }
    const cjkWordEquivalents = Math.max(
      1,
      Math.round(nonSpaceChars / CJK_CHARS_PER_WORD),
    );
    wordCount = spacedOtherWords + cjkWordEquivalents;
  } else {
    wordCount = Math.max(1, tokens.length);
  }

  const safeRate =
    Number.isFinite(prosody.rateMultiplier) && prosody.rateMultiplier > 0
      ? prosody.rateMultiplier
      : 1.0;
  const speechMs = (wordCount * MS_PER_WORD_AT_1X) / safeRate;
  const estimatedDurationMs = Math.max(
    1,
    Math.round(speechMs + prosody.pauseBeforeMs + prosody.pauseAfterMs),
  );

  return { wordCount, estimatedDurationMs };
}

/**
 * Converts extracted RawBlock[] and detected languages into a complete DocumentModel
 * with sequential SemanticBlocks, OutlineItems, and prosody-annotated SpeechChunks.
 */
export function buildDocumentModel(input: BuildDocumentModelInput): DocumentModel {
  const primaryLang =
    normalizeBcp47(input.primaryLanguage.language) || 'en-US';
  const blocks: SemanticBlock[] = [];
  const outline: OutlineItem[] = [];
  const chunks: SpeechChunk[] = [];
  const seenLanguages = new Set<string>();
  const detectedLanguages: string[] = [];

  for (let rawIdx = 0; rawIdx < input.blocks.length; rawIdx += 1) {
    const raw = input.blocks[rawIdx];
    const cleanBlockText =
      typeof raw?.text === 'string' ? raw.text.replace(/\s+/g, ' ').trim() : '';
    if (!cleanBlockText) {
      continue;
    }

    const blockIndex = blocks.length;
    const blockId = `blk_${blockIndex}`;
    const rawBlockLang =
      input.blockLanguages?.[`blk_${rawIdx}`] ??
      input.blockLanguages?.[String(rawIdx)];
    const normalizedBlockLang = rawBlockLang
      ? normalizeBcp47(rawBlockLang)
      : '';
    const chunkLang = normalizedBlockLang || primaryLang;

    const headingLevel = parseHeadingLevel(raw.kind, raw.headingLevel);
    const semanticBlock: SemanticBlock = {
      id: blockId,
      kind: raw.kind,
      text: cleanBlockText,
      ...(headingLevel !== undefined ? { headingLevel } : {}),
      ...(normalizedBlockLang ? { lang: normalizedBlockLang } : {}),
      ...(raw.pageNumber !== undefined ? { pageNumber: raw.pageNumber } : {}),
      ...(raw.listIndex !== undefined ? { listIndex: raw.listIndex } : {}),
      ...(raw.isListEnd !== undefined ? { isListEnd: raw.isListEnd } : {}),
    };
    blocks.push(semanticBlock);

    const split = splitSentences(cleanBlockText, chunkLang);
    const sentences = split.length > 0 ? split : [cleanBlockText];

    if (headingLevel !== undefined && sentences.length > 0) {
      outline.push({
        blockId,
        chunkIndex: chunks.length,
        level: headingLevel,
        title: cleanBlockText,
      });
    }

    if (!seenLanguages.has(chunkLang)) {
      seenLanguages.add(chunkLang);
      detectedLanguages.push(chunkLang);
    }

    for (let sIdx = 0; sIdx < sentences.length; sIdx += 1) {
      const sentenceText = sentences[sIdx];
      const isBlockStart = sIdx === 0;
      const isBlockEnd = sIdx === sentences.length - 1;
      const prosody = getProsodyForChunk(raw.kind, {
        text: sentenceText,
        isBlockEnd,
        isListEnd: raw.isListEnd,
      });
      const ssml = buildChunkSsml(sentenceText, prosody);
      const { wordCount, estimatedDurationMs } = estimateWordCountAndDurationMs(
        sentenceText,
        prosody,
      );

      chunks.push({
        index: chunks.length,
        blockId,
        blockIndex,
        blockKind: raw.kind,
        text: sentenceText,
        ssml,
        lang: chunkLang,
        prosody,
        isBlockStart,
        isBlockEnd,
        wordCount,
        estimatedDurationMs,
      });
    }
  }

  if (detectedLanguages.length === 0) {
    detectedLanguages.push(primaryLang);
  }

  const totalWords = chunks.reduce((sum, c) => sum + c.wordCount, 0);
  const estimatedTotalMsAt1x = chunks.reduce(
    (sum, c) => sum + c.estimatedDurationMs,
    0,
  );

  return {
    docId: input.docId,
    title: input.title,
    url: input.url,
    sourceType: input.sourceType,
    ...(input.byline ? { byline: input.byline } : {}),
    primaryLanguage: {
      ...input.primaryLanguage,
      language: primaryLang,
    },
    detectedLanguages,
    blocks,
    outline,
    chunks,
    totalWords,
    estimatedTotalMsAt1x,
    createdAt: Date.now(),
  };
}
