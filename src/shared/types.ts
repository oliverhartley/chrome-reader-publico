export type SourceType = 'article' | 'selection' | 'pdf' | 'gdocs' | 'paste';

export type BlockKind =
  | 'h1'
  | 'h2'
  | 'h3'
  | 'h4'
  | 'h5'
  | 'h6'
  | 'p'
  | 'blockquote'
  | 'li'
  | 'figcaption';

export interface SemanticBlock {
  id: string; // Stable sequential ID: 'blk_0', 'blk_1', ...
  kind: BlockKind;
  headingLevel?: 1 | 2 | 3 | 4 | 5 | 6;
  text: string; // Cleaned, noise-filtered readable text
  lang?: string; // Canonical BCP-47 tag if overridden per block
  pageNumber?: number; // 1-based page number for PDFs
  listIndex?: number; // 1-based position in list when kind === 'li'
  isListEnd?: boolean;
}

export interface OutlineItem {
  blockId: string;
  chunkIndex: number; // First SpeechChunk index belonging to this heading
  level: 1 | 2 | 3 | 4 | 5 | 6;
  title: string;
}

export type EmphasisLevel = 'none' | 'moderate' | 'strong';

export interface ProsodySpec {
  pauseBeforeMs: number;
  pauseAfterMs: number;
  rateMultiplier: number; // Relative structural multiplier, e.g. 0.92 for h1, 1.0 for p
  pitchSemitones: number; // Relative semitones, e.g. +1.0 for h1, -0.5 for blockquote
  emphasis: EmphasisLevel;
}

export interface SpeechChunk {
  index: number; // 0-based sequential index across document
  blockId: string;
  blockIndex: number;
  blockKind: BlockKind;
  text: string; // Spoken sentence/clause text
  ssml: string; // Safe XML-escaped <speak><prosody pitch="...">...</prosody></speak>
  lang: string; // Canonical BCP-47 tag for this chunk
  prosody: ProsodySpec;
  isBlockStart: boolean;
  isBlockEnd: boolean;
  wordCount: number;
  estimatedDurationMs: number; // At 1.0x base speed (excludes dynamic playback speed division)
}

export interface LanguageDetectionResult {
  language: string; // Canonical BCP-47 tag (e.g. 'en-US', 'fr-FR', 'ja-JP', 'bn')
  baseLanguage: string; // Primary subtag (e.g. 'en', 'fr', 'ja', 'bn')
  source: 'chrome-i18n' | 'html-lang' | 'default';
  confidence: number; // 0..100
  isReliable: boolean;
}

export interface DocumentModel {
  docId: string; // Unique ID per extracted document load
  title: string;
  url: string;
  sourceType: SourceType;
  byline?: string;
  primaryLanguage: LanguageDetectionResult;
  detectedLanguages: string[]; // Distinct BCP-47 tags present across chunks
  blocks: SemanticBlock[];
  outline: OutlineItem[];
  chunks: SpeechChunk[];
  totalWords: number;
  estimatedTotalMsAt1x: number;
  createdAt: number;
}

export type ActiveEngineKind = 'web-speech';
export type ThemeMode = 'system' | 'light' | 'dark';

export interface VoiceInfo {
  id: string; // Cloud voice name (e.g. 'en-US-Neural2-F'), Gemini name ('Kore'), or WebSpeech voiceURI
  name: string;
  lang: string; // Canonical BCP-47 tag
  engine: ActiveEngineKind;
  gender?: 'FEMALE' | 'MALE' | 'NEUTRAL' | 'UNKNOWN';
  qualityScore: number; // Derived ranking score for automatic selection
  supportsSsmlProsody: boolean;
  supportsSsmlEmphasis: boolean;
}

export type VoicePreferenceMap = Record<string, string>; // key: normalized BCP-47 or base lang -> VoiceInfo.id

export interface ExtensionSettings {
  voicePreferences: VoicePreferenceMap; // Per-language voice overrides
  playbackSpeed: number; // 0.75..2.5 (default 1.0)
  theme: ThemeMode; // Default 'system'
  autoScroll: boolean; // Default true
  pageHighlight: boolean; // Default true
  perParagraphLanguageDetection: boolean; // Default true
}

export type PlaybackStatus =
  | 'idle'
  | 'loading'
  | 'playing'
  | 'paused'
  | 'stopped'
  | 'completed'
  | 'error';

export interface PlaybackState {
  docId: string | null;
  status: PlaybackStatus;
  activeEngine: ActiveEngineKind;
  currentChunkIndex: number;
  totalChunks: number;
  currentBlockId: string | null;
  currentChunkLang: string | null;
  currentVoiceId: string | null;
  speed: number; // 0.75..2.5
  progressPercent: number; // 0..100
  elapsedMs: number;
  remainingMs: number;
  errorMessage: string | null;
}

export type ExtractionMode = 'auto' | 'article' | 'selection' | 'pdf' | 'gdocs';

export type ExtractionErrorCode =
  | 'NO_ACTIVE_TAB'
  | 'UNSUPPORTED_URL' // chrome://, chrome-extension://, edge://, Chrome Web Store
  | 'ACTIVE_TAB_REQUIRED' // User must click toolbar icon / context menu / shortcut to grant activeTab
  | 'CORP_POLICY_BLOCKED' // ExtensionSettings policy blocks scripting on a managed host
  | 'FILE_ACCESS_REQUIRED' // file:// URL blocked unless "Allow access to file URLs" is enabled or file dropped
  | 'GDOCS_EXPORT_FORBIDDEN' // Export disabled by doc owner and DOM/modelChunk empty
  | 'PDF_FETCH_FAILED'
  | 'PDF_TOO_LARGE' // > 25 MB single-message / chunked guard
  | 'PDF_EMPTY' // Scanned image-only PDF with 0 extractable text items
  | 'EMPTY_CONTENT'
  | 'UNKNOWN';

export interface RawBlock {
  kind: BlockKind;
  text: string;
  headingLevel?: 1 | 2 | 3 | 4 | 5 | 6;
  pageNumber?: number;
  listIndex?: number;
  isListEnd?: boolean;
}

export type RawExtractionPayload =
  | {
      kind: 'blocks';
      sourceType: SourceType;
      title: string;
      url: string;
      htmlLang?: string;
      byline?: string;
      blocks: RawBlock[];
    }
  | {
      kind: 'pdf_bytes';
      sourceType: 'pdf';
      title: string;
      url: string;
      byteLength: number;
      base64: string;
    }
  | {
      kind: 'error';
      errorCode: ExtractionErrorCode;
      message: string;
      url?: string;
    };

export type RuntimeMessage =
  // SidePanel -> Background
  | { target: 'background'; type: 'CMD_GET_SNAPSHOT' }
  | {
      target: 'background';
      type: 'CMD_EXTRACT_ACTIVE_TAB';
      mode: ExtractionMode;
      windowId?: number;
    }
  | {
      target: 'background';
      type: 'CMD_LOAD_DOCUMENT';
      document: DocumentModel;
      autoPlay: boolean;
    }
  | { target: 'background'; type: 'CMD_PLAY'; fromChunkIndex?: number }
  | { target: 'background'; type: 'CMD_PAUSE' }
  | { target: 'background'; type: 'CMD_RESUME' }
  | { target: 'background'; type: 'CMD_STOP' }
  | { target: 'background'; type: 'CMD_NEXT_SENTENCE' }
  | { target: 'background'; type: 'CMD_PREV_SENTENCE' }
  | { target: 'background'; type: 'CMD_NEXT_PARAGRAPH' }
  | { target: 'background'; type: 'CMD_PREV_PARAGRAPH' }
  | {
      target: 'background';
      type: 'CMD_JUMP_TO_BLOCK';
      blockId: string;
      autoPlay?: boolean;
    }
  | { target: 'background'; type: 'CMD_SET_SPEED'; speed: number }
  | {
      target: 'background';
      type: 'CMD_UPDATE_SETTINGS';
      settings: Partial<ExtensionSettings>;
    }
  | { target: 'background'; type: 'CMD_LIST_VOICES' }

  // Background -> Offscreen
  | {
      target: 'offscreen';
      type: 'OFFSCREEN_PARSE_PDF';
      title: string;
      url: string;
      base64: string;
    }
  | {
      target: 'offscreen';
      type: 'OFFSCREEN_FETCH_PARSE_PDF';
      title: string;
      url: string;
    }
  | {
      target: 'offscreen';
      type: 'OFFSCREEN_LOAD_DOC';
      document: DocumentModel;
      settings: ExtensionSettings;
      autoPlay: boolean;
      initialChunkIndex?: number;
      initialSpeed?: number;
    }
  | { target: 'offscreen'; type: 'OFFSCREEN_PLAY'; fromChunkIndex?: number }
  | { target: 'offscreen'; type: 'OFFSCREEN_PAUSE' }
  | { target: 'offscreen'; type: 'OFFSCREEN_RESUME' }
  | { target: 'offscreen'; type: 'OFFSCREEN_STOP' }
  | {
      target: 'offscreen';
      type: 'OFFSCREEN_SEEK_CHUNK';
      chunkIndex: number;
      autoPlay?: boolean;
    }
  | { target: 'offscreen'; type: 'OFFSCREEN_SET_SPEED'; speed: number }
  | {
      target: 'offscreen';
      type: 'OFFSCREEN_UPDATE_SETTINGS';
      settings: ExtensionSettings;
    }
  | { target: 'offscreen'; type: 'OFFSCREEN_GET_STATE' }
  | {
      target: 'offscreen';
      type: 'OFFSCREEN_LIST_VOICES';
    }

  // Offscreen / Background -> SidePanel (broadcast)
  | {
      target: 'broadcast';
      type: 'EVT_SNAPSHOT';
      document: DocumentModel | null;
      playback: PlaybackState;
      isExtracting: boolean;
      extractionError: {
        code: ExtractionErrorCode;
        message: string;
        url?: string;
      } | null;
      extractionNotice?: {
        code: ExtractionErrorCode;
        message: string;
        url?: string;
      } | null;
    }
  | {
      target: 'broadcast';
      type: 'EVT_PLAYBACK_STATE';
      playback: PlaybackState;
    }
  | {
      target: 'broadcast';
      type: 'EVT_EXTRACTION_STATUS';
      loading: boolean;
      error: {
        code: ExtractionErrorCode;
        message: string;
        url?: string;
      } | null;
    }

  // Background -> Content script (source web tab)
  | {
      target: 'content';
      type: 'CR_HIGHLIGHT_CHUNK';
      docId: string;
      blockIndex: number;
      blockText: string;
      blockKind: BlockKind;
      chunkIndex: number;
      chunkText: string;
      chunkStartInBlock: number;
      chunkOccurrenceInBlock: number;
      autoScroll: boolean;
    }
  | {
      target: 'content';
      type: 'CR_HIGHLIGHT_CLEAR';
      docId?: string;
    };
