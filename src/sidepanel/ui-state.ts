import { baseLanguage, normalizeBcp47 } from '../language/language-detector.js';
import { DEFAULT_SETTINGS, DEFAULT_SPEED } from '../shared/constants.js';
import type {
  DocumentModel,
  ExtensionSettings,
  ExtractionErrorCode,
  OutlineItem,
  PlaybackState,
  SourceType,
  ThemeMode,
  VoiceInfo,
  VoicePreferenceMap,
} from '../shared/types.js';

export type EffectiveTheme = 'light' | 'dark';

export interface ExtractionErrorView {
  code: ExtractionErrorCode;
  message: string;
  url?: string;
}

export interface ErrorCardAction {
  id: 'paste' | 'retry-auto' | 'retry-article' | 'retry-selection' | 'dismiss';
  label: string;
  primary?: boolean;
}

export interface ErrorCardModel {
  code: ExtractionErrorCode;
  title: string;
  body: string;
  url?: string;
  actions: ErrorCardAction[];
}

export type ShortcutAction =
  | 'toggle-play-pause'
  | 'prev-sentence'
  | 'next-sentence'
  | 'prev-paragraph'
  | 'next-paragraph'
  | 'speed-up'
  | 'speed-down'
  | 'toggle-outline'
  | 'toggle-theme'
  | 'escape';

export interface ShortcutTargetLike {
  tagName?: string;
  isContentEditable?: boolean;
  getAttribute?: (name: string) => string | null;
  closest?: (selector: string) => unknown;
}

export interface ShortcutKeyEventLike {
  key: string;
  code?: string;
  shiftKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  target?: EventTarget | ShortcutTargetLike | null;
}

export interface OutlineViewItem extends OutlineItem {
  isActive: boolean;
}

export interface SidePanelUiState {
  document: DocumentModel | null;
  playback: PlaybackState;
  settings: ExtensionSettings;
  isExtracting: boolean;
  extractionError: ExtractionErrorView | null;
  extractionNotice: ExtractionErrorView | null;
  outlineOpen: boolean;
  settingsOpen: boolean;
  pastePanelOpen: boolean;
  userScrolledAway: boolean;
  systemPrefersDark: boolean;
  effectiveTheme: EffectiveTheme;
  availableVoices: VoiceInfo[];
}

export type UiAction =
  | {
      type: 'SNAPSHOT_RECEIVED';
      document: DocumentModel | null;
      playback: PlaybackState;
      isExtracting: boolean;
      extractionError: ExtractionErrorView | null;
      extractionNotice?: ExtractionErrorView | null;
    }
  | { type: 'PLAYBACK_STATE_RECEIVED'; playback: PlaybackState }
  | {
      type: 'EXTRACTION_STATUS_RECEIVED';
      loading: boolean;
      error: ExtractionErrorView | null;
    }
  | { type: 'SETTINGS_UPDATED'; settings: ExtensionSettings }
  | { type: 'SYSTEM_THEME_CHANGED'; systemPrefersDark: boolean }
  | { type: 'TOGGLE_OUTLINE'; open?: boolean }
  | { type: 'TOGGLE_SETTINGS'; open?: boolean }
  | { type: 'TOGGLE_PASTE_PANEL'; open?: boolean }
  | { type: 'SET_USER_SCROLLED_AWAY'; value: boolean }
  | { type: 'VOICES_LOADED'; voices: VoiceInfo[] }
  | { type: 'CLEAR_ERROR' }
  | { type: 'CLEAR_NOTICE' }
  | { type: 'OPEN_PASTE_FROM_ERROR' };

export const COMMON_BCP47_LANGUAGES: readonly string[] = [
  'en-US',
  'en-GB',
  'es-ES',
  'fr-FR',
  'de-DE',
  'it-IT',
  'pt-BR',
  'ja-JP',
  'zh-CN',
  'zh-TW',
  'ko-KR',
  'ar-XA',
  'hi-IN',
  'ru-RU',
  'nl-NL',
  'pl-PL',
  'tr-TR',
  'vi-VN',
  'th-TH',
  'uk-UA',
];

export function createIdlePlaybackState(speed = DEFAULT_SPEED): PlaybackState {
  return {
    docId: null,
    status: 'idle',
    activeEngine: 'web-speech',
    currentChunkIndex: 0,
    totalChunks: 0,
    currentBlockId: null,
    currentChunkLang: null,
    currentVoiceId: null,
    speed,
    progressPercent: 0,
    elapsedMs: 0,
    remainingMs: 0,
    errorMessage: null,
  };
}

export function resolveEffectiveTheme(
  themeSetting: ThemeMode,
  systemPrefersDark: boolean,
): EffectiveTheme {
  if (themeSetting === 'dark') {
    return 'dark';
  }
  if (themeSetting === 'light') {
    return 'light';
  }
  return systemPrefersDark ? 'dark' : 'light';
}

export function createInitialUiState(
  options: {
    settings?: ExtensionSettings;
    systemPrefersDark?: boolean;
  } = {},
): SidePanelUiState {
  const settings = options.settings ?? {
    ...DEFAULT_SETTINGS,
    voicePreferences: {},
  };
  const systemPrefersDark = Boolean(options.systemPrefersDark);
  return {
    document: null,
    playback: createIdlePlaybackState(settings.playbackSpeed),
    settings,
    isExtracting: false,
    extractionError: null,
    extractionNotice: null,
    outlineOpen: false,
    settingsOpen: false,
    pastePanelOpen: false,
    userScrolledAway: false,
    systemPrefersDark,
    effectiveTheme: resolveEffectiveTheme(settings.theme, systemPrefersDark),
    availableVoices: [],
  };
}

export function reduceUiState(
  state: SidePanelUiState,
  action: UiAction,
): SidePanelUiState {
  switch (action.type) {
    case 'SNAPSHOT_RECEIVED': {
      const docChanged = state.document?.docId !== action.document?.docId;
      return {
        ...state,
        document: action.document,
        playback: action.playback,
        isExtracting: action.isExtracting,
        extractionError: action.extractionError,
        extractionNotice: action.extractionNotice ?? null,
        userScrolledAway: docChanged ? false : state.userScrolledAway,
      };
    }

    case 'PLAYBACK_STATE_RECEIVED': {
      const chunkChanged =
        state.playback.currentChunkIndex !== action.playback.currentChunkIndex;
      return {
        ...state,
        playback: action.playback,
        userScrolledAway:
          action.playback.status === 'stopped' && chunkChanged
            ? false
            : state.userScrolledAway,
      };
    }

    case 'EXTRACTION_STATUS_RECEIVED':
      return {
        ...state,
        isExtracting: action.loading,
        extractionError: action.error,
        extractionNotice:
          action.loading || action.error ? null : state.extractionNotice,
      };

    case 'SETTINGS_UPDATED':
      return {
        ...state,
        settings: action.settings,
        effectiveTheme: resolveEffectiveTheme(
          action.settings.theme,
          state.systemPrefersDark,
        ),
      };

    case 'SYSTEM_THEME_CHANGED':
      return {
        ...state,
        systemPrefersDark: action.systemPrefersDark,
        effectiveTheme: resolveEffectiveTheme(
          state.settings.theme,
          action.systemPrefersDark,
        ),
      };

    case 'TOGGLE_OUTLINE': {
      const next = action.open ?? !state.outlineOpen;
      return {
        ...state,
        outlineOpen: next,
        settingsOpen: next ? false : state.settingsOpen,
      };
    }

    case 'TOGGLE_SETTINGS': {
      const next = action.open ?? !state.settingsOpen;
      return {
        ...state,
        settingsOpen: next,
        outlineOpen: next ? false : state.outlineOpen,
      };
    }

    case 'TOGGLE_PASTE_PANEL': {
      const next = action.open ?? !state.pastePanelOpen;
      return {
        ...state,
        pastePanelOpen: next,
      };
    }

    case 'SET_USER_SCROLLED_AWAY':
      return {
        ...state,
        userScrolledAway: action.value,
      };

    case 'VOICES_LOADED':
      return {
        ...state,
        availableVoices: action.voices,
      };

    case 'CLEAR_ERROR':
      return {
        ...state,
        extractionError: null,
      };

    case 'CLEAR_NOTICE':
      return {
        ...state,
        extractionNotice: null,
      };

    case 'OPEN_PASTE_FROM_ERROR':
      return {
        ...state,
        extractionError: null,
        pastePanelOpen: true,
      };

    default:
      return state;
  }
}

export function formatTimeMs(ms: number): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) {
    return '00:00';
  }
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  const ss = String(seconds).padStart(2, '0');
  if (hours > 0) {
    const mm = String(minutes).padStart(2, '0');
    return `${hours}:${mm}:${ss}`;
  }
  const mm = String(minutes).padStart(2, '0');
  return `${mm}:${ss}`;
}

export function isSelectionScopedErrorMessage(message: string): boolean {
  if (typeof message !== 'string' || message.length === 0) {
    return false;
  }
  return (
    message.includes('Read selected text aloud') ||
    message.includes('currently selected') ||
    message.includes('Side Panel Selection button')
  );
}

export function formatErrorCard(
  code: ExtractionErrorCode,
  message: string,
  url?: string,
  options?: { mode?: 'auto' | 'article' | 'selection' },
): ErrorCardModel {
  const safeMessage = message?.trim() || '';
  switch (code) {
    case 'CORP_POLICY_BLOCKED':
      return {
        code,
        title: 'Blocked by Chrome Enterprise Policy',
        body:
          'Chrome Enterprise ExtensionSettings policy prevents reading this host directly. Right-clicking highlighted text and choosing "Read selected text aloud" still works, or paste text directly below.',
        ...(url ? { url } : {}),
        actions: [
          { id: 'paste', label: 'Paste Text Instead', primary: true },
          { id: 'dismiss', label: 'Dismiss' },
        ],
      };

    case 'ACTIVE_TAB_REQUIRED': {
      const hasSelectionGuidance =
        safeMessage.includes('Read selected text aloud') &&
        safeMessage.includes('Alt+Shift+R');
      return {
        code,
        title: 'Active Tab Permission Needed',
        body: hasSelectionGuidance
          ? safeMessage
          : 'Chrome requires an explicit gesture on the active tab before reading it. Click the Chrome Reader toolbar icon, press Alt+Shift+R (Cmd+Shift+R on Mac), or right-click the page and choose "Read page aloud" or "Read selected text aloud".',
        ...(url ? { url } : {}),
        actions: [
          { id: 'retry-auto', label: 'Try Again', primary: true },
          { id: 'paste', label: 'Paste Text Instead' },
        ],
      };
    }

    case 'FILE_ACCESS_REQUIRED':
      return {
        code,
        title: 'Local File Access Restricted',
        body:
          'Chrome blocks reading file:// PDFs until "Allow access to file URLs" is enabled under chrome://extensions Details — or drag and drop the PDF directly into this Side Panel.',
        ...(url ? { url } : {}),
        actions: [
          { id: 'paste', label: 'Drop PDF / Paste Text', primary: true },
          { id: 'dismiss', label: 'Dismiss' },
        ],
      };

    case 'GDOCS_EXPORT_FORBIDDEN':
      return {
        code,
        title: 'Google Doc Export Restricted',
        body:
          safeMessage ||
          'This Google Doc restricts download/export and did not expose readable chunks. Select text and right-click "Read selected text aloud", or copy & paste the text below.',
        ...(url ? { url } : {}),
        actions: [
          { id: 'paste', label: 'Paste Text Instead', primary: true },
          { id: 'dismiss', label: 'Dismiss' },
        ],
      };

    case 'PDF_EMPTY':
      return {
        code,
        title: 'Scanned or Empty PDF',
        body:
          safeMessage ||
          'No extractable text layer was found in this PDF (it may contain scanned images only).',
        ...(url ? { url } : {}),
        actions: [
          { id: 'paste', label: 'Drop PDF / Paste Text', primary: true },
          { id: 'dismiss', label: 'Dismiss' },
        ],
      };

    case 'PDF_TOO_LARGE':
      return {
        code,
        title: 'PDF Exceeds 25 MB Limit',
        body:
          safeMessage ||
          'This PDF exceeds the 25 MB tab extraction limit. Drop the PDF directly into the Side Panel or paste a section below.',
        ...(url ? { url } : {}),
        actions: [
          { id: 'paste', label: 'Drop PDF / Paste Text', primary: true },
          { id: 'dismiss', label: 'Dismiss' },
        ],
      };

    case 'PDF_FETCH_FAILED':
      return {
        code,
        title: 'Unable to Load PDF',
        body:
          safeMessage ||
          'Failed to fetch or decode this PDF from the active tab. Try dragging and dropping the PDF file into the Side Panel.',
        ...(url ? { url } : {}),
        actions: [
          { id: 'paste', label: 'Drop PDF / Paste Text', primary: true },
          { id: 'retry-auto', label: 'Try Again' },
        ],
      };

    case 'UNSUPPORTED_URL':
      return {
        code,
        title: 'Unsupported Browser Page',
        body:
          'Chrome restricts extensions on internal browser pages (chrome://, chrome-extension://, devtools://, edge://, about:, Chrome Web Store). Switch to an article or PDF tab, or paste text below.',
        ...(url ? { url } : {}),
        actions: [
          { id: 'paste', label: 'Paste Text Instead', primary: true },
          { id: 'dismiss', label: 'Dismiss' },
        ],
      };

    case 'NO_ACTIVE_TAB':
      return {
        code,
        title: 'No Active Tab Found',
        body:
          'Focus a browser tab with readable content, or open the PDF / Paste panel to read local files and text.',
        actions: [
          { id: 'retry-auto', label: 'Try Again', primary: true },
          { id: 'paste', label: 'Paste Text Instead' },
        ],
      };

    case 'EMPTY_CONTENT': {
      const isSelectionRetry =
        options?.mode === 'selection' ||
        isSelectionScopedErrorMessage(safeMessage);
      return {
        code,
        title: 'No Readable Content Found',
        body:
          safeMessage ||
          'Could not extract readable text from this page. Try highlighting text and clicking "Selection", or paste text below.',
        ...(url ? { url } : {}),
        actions: isSelectionRetry
          ? [
              { id: 'paste', label: 'Paste Text Instead', primary: true },
              { id: 'retry-selection', label: 'Retry Selection' },
            ]
          : [
              { id: 'paste', label: 'Paste Text Instead', primary: true },
              { id: 'retry-article', label: 'Retry Article' },
            ],
      };
    }

    case 'UNKNOWN':
    default:
      return {
        code,
        title: 'Extraction Failed',
        body:
          safeMessage ||
          'An unexpected error occurred while reading this page.',
        ...(url ? { url } : {}),
        actions: [
          { id: 'retry-auto', label: 'Try Again', primary: true },
          { id: 'paste', label: 'Paste Text Instead' },
        ],
      };
  }
}

function isTargetEditable(target: ShortcutTargetLike | null | undefined): boolean {
  if (!target) {
    return false;
  }
  const tag = target.tagName?.toUpperCase() ?? '';
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
    return true;
  }
  if (target.isContentEditable) {
    return true;
  }
  const ceAttr = target.getAttribute?.('contenteditable');
  if (ceAttr === '' || ceAttr === 'true' || ceAttr === 'plaintext-only') {
    return true;
  }
  if (
    typeof target.closest === 'function' &&
    target.closest(
      'input, textarea, select, [contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"]',
    )
  ) {
    return true;
  }
  return false;
}

function isTargetInteractiveControl(
  target: ShortcutTargetLike | null | undefined,
): boolean {
  if (!target) {
    return false;
  }
  const tag = target.tagName?.toUpperCase() ?? '';
  if (tag === 'BUTTON' || tag === 'A' || tag === 'SUMMARY') {
    return true;
  }
  const role = target.getAttribute?.('role')?.toLowerCase();
  if (role === 'button' || role === 'link') {
    return true;
  }
  if (
    typeof target.closest === 'function' &&
    target.closest('button, a, summary, [role="button"], [role="link"]')
  ) {
    return true;
  }
  return false;
}

export function mapShortcutAction(
  keyEvent: ShortcutKeyEventLike,
): ShortcutAction | null {
  if (!keyEvent || keyEvent.ctrlKey || keyEvent.metaKey || keyEvent.altKey) {
    return null;
  }

  const target = (keyEvent.target ?? null) as ShortcutTargetLike | null;
  if (isTargetEditable(target)) {
    return null;
  }

  const key = keyEvent.key ?? '';
  const code = keyEvent.code ?? '';
  const isSpace = key === ' ' || key === 'Spacebar' || code === 'Space';

  if (isSpace) {
    if (isTargetInteractiveControl(target)) {
      return null;
    }
    return 'toggle-play-pause';
  }

  if ((keyEvent.shiftKey && key === 'ArrowLeft') || key === '[') {
    return 'prev-paragraph';
  }
  if ((keyEvent.shiftKey && key === 'ArrowRight') || key === ']') {
    return 'next-paragraph';
  }
  if ((!keyEvent.shiftKey && key === 'ArrowLeft') || key.toLowerCase() === 'j') {
    return 'prev-sentence';
  }
  if ((!keyEvent.shiftKey && key === 'ArrowRight') || key.toLowerCase() === 'l') {
    return 'next-sentence';
  }
  if (key === 'ArrowUp' || key === '+' || key === '=') {
    return 'speed-up';
  }
  if (key === 'ArrowDown' || key === '-' || key === '_') {
    return 'speed-down';
  }
  if (key.toLowerCase() === 'o') {
    return 'toggle-outline';
  }
  if (key.toLowerCase() === 't') {
    return 'toggle-theme';
  }
  if (key === 'Escape') {
    return 'escape';
  }

  return null;
}

export function findActiveOutlineBlockId(
  doc: DocumentModel | null,
  currentChunkIndex: number,
): string | null {
  if (!doc || doc.outline.length === 0 || doc.chunks.length === 0) {
    return null;
  }
  const safeIdx = Math.max(
    0,
    Math.min(
      doc.chunks.length - 1,
      Number.isFinite(currentChunkIndex) ? Math.floor(currentChunkIndex) : 0,
    ),
  );

  let activeBlockId: string | null = null;
  for (const item of doc.outline) {
    if (item.chunkIndex <= safeIdx) {
      activeBlockId = item.blockId;
    } else {
      break;
    }
  }
  return activeBlockId;
}

export function buildOutlineViewItems(
  doc: DocumentModel | null,
  currentChunkIndex: number,
): OutlineViewItem[] {
  if (!doc || doc.outline.length === 0) {
    return [];
  }
  const activeId = findActiveOutlineBlockId(doc, currentChunkIndex);
  return doc.outline.map((item) => ({
    ...item,
    isActive: item.blockId === activeId,
  }));
}

export function normalizeCustomLanguageTag(raw: string): string {
  return normalizeBcp47(raw);
}

const VOICE_BASE_ALIASES: Record<string, string[]> = {
  zh: ['zh', 'cmn'],
  cmn: ['cmn', 'zh'],
  no: ['no', 'nb'],
  nb: ['nb', 'no'],
  tl: ['tl', 'fil'],
  fil: ['fil', 'tl'],
  iw: ['iw', 'he'],
  he: ['he', 'iw'],
  in: ['in', 'id'],
  id: ['id', 'in'],
  ji: ['ji', 'yi'],
  yi: ['yi', 'ji'],
  mo: ['mo', 'ro'],
  ro: ['ro', 'mo'],
};

const CANTONESE_VOICE_TAGS = new Set([
  'zh-HK',
  'zh-Hant-HK',
  'yue',
  'yue-HK',
  'yue-Hant-HK',
]);

const SIMPLIFIED_MANDARIN_VOICE_TAGS = new Set([
  'zh-CN',
  'zh-Hans',
  'zh-Hans-CN',
  'cmn-CN',
  'cmn-Hans-CN',
]);

const TRADITIONAL_MANDARIN_VOICE_TAGS = new Set([
  'zh-TW',
  'zh-Hant',
  'zh-Hant-TW',
  'cmn-TW',
  'cmn-Hant-TW',
]);

function isCantoneseVoiceTag(tag: string): boolean {
  const norm = normalizeBcp47(tag);
  const base = baseLanguage(norm);
  return (
    CANTONESE_VOICE_TAGS.has(norm) ||
    base === 'yue' ||
    ((base === 'zh' || base === 'cmn') && norm.endsWith('-HK'))
  );
}

function getEquivalentBasesForTag(tag: string): Set<string> {
  if (isCantoneseVoiceTag(tag)) {
    return new Set(['yue']);
  }
  const norm = normalizeBcp47(tag);
  const base = baseLanguage(norm || tag);
  const rawBase = tag.trim().split(/[-_]/)[0]?.toLowerCase() ?? '';
  const bases = new Set<string>();
  if (base) {
    for (const alias of VOICE_BASE_ALIASES[base] ?? [base]) {
      bases.add(alias);
    }
  }
  if (rawBase) {
    for (const alias of VOICE_BASE_ALIASES[rawBase] ?? [rawBase]) {
      bases.add(alias);
    }
  }
  return bases;
}

function getExactAliasTagsForUi(targetLang: string): Set<string> {
  const canonical = normalizeBcp47(targetLang) || targetLang.trim();
  const out = new Set<string>();
  if (targetLang.trim()) {
    out.add(targetLang.trim().toLowerCase());
  }
  if (canonical) {
    out.add(canonical.toLowerCase());
  }

  if (CANTONESE_VOICE_TAGS.has(canonical) || canonical === 'yue') {
    for (const t of CANTONESE_VOICE_TAGS) out.add(t.toLowerCase());
    return out;
  }
  if (SIMPLIFIED_MANDARIN_VOICE_TAGS.has(canonical)) {
    for (const t of SIMPLIFIED_MANDARIN_VOICE_TAGS) out.add(t.toLowerCase());
    return out;
  }
  if (TRADITIONAL_MANDARIN_VOICE_TAGS.has(canonical)) {
    for (const t of TRADITIONAL_MANDARIN_VOICE_TAGS) out.add(t.toLowerCase());
    return out;
  }

  const parts = canonical.split('-');
  const primary = parts[0]?.toLowerCase() ?? '';
  const rest = parts.slice(1).join('-').toLowerCase();
  for (const aliasBase of VOICE_BASE_ALIASES[primary] ?? [primary]) {
    if (aliasBase) {
      out.add(rest ? `${aliasBase}-${rest}` : aliasBase);
    }
  }
  return out;
}

export function doesVoiceMatchLanguage(
  voiceLang: string,
  targetLang: string,
): boolean {
  if (voiceLang === 'mul') {
    return true;
  }
  const targetIsCantonese = isCantoneseVoiceTag(targetLang);
  const voiceIsCantonese = isCantoneseVoiceTag(voiceLang);
  if (targetIsCantonese !== voiceIsCantonese) {
    return false;
  }

  const vNorm = normalizeBcp47(voiceLang);
  const tNorm = normalizeBcp47(targetLang);
  if (
    vNorm &&
    tNorm &&
    vNorm.toLowerCase() === tNorm.toLowerCase()
  ) {
    return true;
  }

  const targetExactAliases = getExactAliasTagsForUi(targetLang);
  if (
    (vNorm && targetExactAliases.has(vNorm.toLowerCase())) ||
    targetExactAliases.has(voiceLang.trim().toLowerCase())
  ) {
    return true;
  }

  const targetBases = getEquivalentBasesForTag(targetLang);
  const voiceBases = getEquivalentBasesForTag(voiceLang);
  for (const b of targetBases) {
    if (voiceBases.has(b)) {
      return true;
    }
  }
  return false;
}

export function resolveDisplayedVoiceOverride(
  preferences: VoicePreferenceMap,
  targetLang: string,
): string {
  if (!preferences || typeof preferences !== 'object') {
    return '';
  }

  const exactKeys = getExactAliasTagsForUi(targetLang);
  for (const [k, v] of Object.entries(preferences)) {
    const kLower = k.trim().toLowerCase();
    const kNorm = normalizeBcp47(k).toLowerCase();
    if (exactKeys.has(kLower) || (kNorm && exactKeys.has(kNorm))) {
      return v;
    }
  }

  const baseKeys = getEquivalentBasesForTag(targetLang);
  for (const [k, v] of Object.entries(preferences)) {
    const kLower = k.trim().toLowerCase();
    const kNorm = normalizeBcp47(k).toLowerCase();
    if (baseKeys.has(kLower) || (kNorm && baseKeys.has(kNorm))) {
      return v;
    }
  }

  return '';
}

export function clearVoiceOverrideForLanguage(
  preferences: VoicePreferenceMap,
  targetLang: string,
  mode: 'automatic' | 'reset' = 'automatic',
): VoicePreferenceMap {
  const nextPrefs: VoicePreferenceMap = { ...preferences };
  const exactKeys = getExactAliasTagsForUi(targetLang);
  const baseKeys = getEquivalentBasesForTag(targetLang);

  let removedExact = false;
  for (const key of Object.keys(nextPrefs)) {
    const kLower = key.trim().toLowerCase();
    const kNorm = normalizeBcp47(key).toLowerCase();
    if (exactKeys.has(kLower) || (kNorm && exactKeys.has(kNorm))) {
      delete nextPrefs[key];
      removedExact = true;
    }
  }

  if (mode === 'reset' || !removedExact) {
    for (const key of Object.keys(nextPrefs)) {
      const kLower = key.trim().toLowerCase();
      const kNorm = normalizeBcp47(key).toLowerCase();
      if (baseKeys.has(kLower) || (kNorm && baseKeys.has(kNorm))) {
        delete nextPrefs[key];
      }
    }
  }

  return nextPrefs;
}

export function buildLanguageDropdownList(
  doc: DocumentModel | null,
  voicePreferences: VoicePreferenceMap = {},
): string[] {
  const seen = new Set<string>();
  const result: string[] = [];

  const addTag = (raw: string | undefined): void => {
    if (!raw || typeof raw !== 'string') {
      return;
    }
    const trimmed = raw.trim();
    if (!trimmed) {
      return;
    }
    const normalized = normalizeBcp47(trimmed) || trimmed;
    const dedupeKey = normalized.toLowerCase();
    if (!seen.has(dedupeKey)) {
      seen.add(dedupeKey);
      result.push(normalized);
    }
  };

  if (doc?.primaryLanguage?.language) {
    addTag(doc.primaryLanguage.language);
  }
  if (doc?.detectedLanguages) {
    for (const lang of doc.detectedLanguages) {
      addTag(lang);
    }
  }
  if (voicePreferences && typeof voicePreferences === 'object') {
    for (const lang of Object.keys(voicePreferences)) {
      addTag(lang);
    }
  }
  for (const common of COMMON_BCP47_LANGUAGES) {
    addTag(common);
  }

  return result;
}

export function formatSourceLabel(sourceType: SourceType): string {
  switch (sourceType) {
    case 'article':
      return 'Article';
    case 'selection':
      return 'Selection';
    case 'pdf':
      return 'PDF';
    case 'gdocs':
      return 'Google Docs';
    case 'paste':
      return 'Pasted';
    default:
      return 'Document';
  }
}
