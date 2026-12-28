import { cleanSpokenText } from '../extraction/noise-filter.js';
import { splitPlainSelectionToBlocks } from '../extraction/selection-extractor.js';
import {
  detectDocumentAndBlockLanguages,
  type DetectLanguageFn,
} from '../language/language-detector.js';
import { buildDocumentModel } from '../parsing/prosody-builder.js';
import { DEFAULT_SPEED, PAGE_HIGHLIGHT_CSS, clampSpeed } from '../shared/constants.js';
import { createSettingsStore, type SettingsStore } from '../shared/storage.js';
import type {
  DocumentModel,
  ExtensionSettings,
  ExtractionErrorCode,
  ExtractionMode,
  PlaybackState,
  RawExtractionPayload,
  RuntimeMessage,
  SourceType,
  SpeechChunk,
  VoiceInfo,
} from '../shared/types.js';
import type { OffscreenMessage, OffscreenResponse } from '../offscreen/offscreen.js';

export const SESSION_STATE_KEY = 'chrome_reader_session_state_v1';

export const MENU_ID_READ_PAGE = 'cr-read-page';
export const MENU_ID_READ_SELECTION = 'cr-read-selection';
export const MENU_ID_OPEN_PANEL = 'cr-open-panel';

export type BackgroundCommand = Extract<RuntimeMessage, { target: 'background' }>;

export interface ExtractionErrorInfo {
  code: ExtractionErrorCode;
  message: string;
  url?: string;
}

export interface BackgroundSnapshot {
  document: DocumentModel | null;
  playback: PlaybackState;
  isExtracting: boolean;
  extractionError: ExtractionErrorInfo | null;
  extractionNotice?: ExtractionErrorInfo | null;
}

export type BackgroundResponse =
  | { ok: true; snapshot: BackgroundSnapshot }
  | { ok: true; state: PlaybackState }
  | { ok: true; settings: ExtensionSettings }
  | { ok: true; voices: VoiceInfo[] }
  | { ok: false; error: string };

export interface SessionStorageLike {
  get(
    keys?: string | string[] | Record<string, unknown> | null,
  ): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
}

export interface TabLike {
  id?: number;
  windowId?: number;
  url?: string;
  title?: string;
}

export interface ServiceWorkerDeps {
  settingsStore?: SettingsStore;
  sessionStorage?: SessionStorageLike | null;
  tabs?: {
    query: (queryInfo: {
      active?: boolean;
      lastFocusedWindow?: boolean;
      windowId?: number;
    }) => Promise<TabLike[]>;
    sendMessage?: (
      tabId: number,
      message: unknown,
      options?: { frameId?: number },
    ) => Promise<unknown>;
  };
  scripting?: {
    executeScript: <Args extends unknown[], Res>(injection: {
      target: { tabId: number; allFrames?: boolean; frameIds?: number[] };
      files?: string[];
      func?: (...args: Args) => Res | Promise<Res>;
      args?: Args;
    }) => Promise<Array<{ frameId?: number; result?: Res }>>;
    insertCSS?: (injection: {
      target: { tabId: number; frameIds?: number[] };
      css?: string;
      files?: string[];
      origin?: 'AUTHOR' | 'USER';
    }) => Promise<void>;
    removeCSS?: (injection: {
      target: { tabId: number; frameIds?: number[] };
      css?: string;
      files?: string[];
      origin?: 'AUTHOR' | 'USER';
    }) => Promise<void>;
  };
  sidePanel?: {
    open: (options: { windowId?: number; tabId?: number }) => Promise<void>;
  };
  contextMenus?: {
    removeAll?: () => Promise<void>;
    create: (
      createProperties: {
        id: string;
        title: string;
        contexts: string[];
      },
      callback?: () => void,
    ) => unknown;
  };
  offscreen?: {
    createDocument: (params: {
      url: string;
      reasons: string[];
      justification: string;
    }) => Promise<void>;
    hasDocument?: () => Promise<boolean>;
  };
  runtime?: {
    getContexts?: (filter: {
      contextTypes?: string[];
    }) => Promise<Array<{ contextType?: string }>>;
    getURL?: (path: string) => string;
    sendMessage?: (message: unknown) => Promise<unknown>;
    lastError?: { message?: string } | undefined;
  };
  extension?: {
    isAllowedFileSchemeAccess?: () => Promise<boolean>;
  };
  detectLanguage?: DetectLanguageFn;
  sendOffscreenMessage?: (msg: OffscreenMessage) => Promise<OffscreenResponse>;
  broadcastMessage?: (msg: RuntimeMessage) => Promise<void>;
  generateDocId?: () => string;
}

function createInitialPlaybackState(speed = DEFAULT_SPEED): PlaybackState {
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

function defaultGenerateDocId(): string {
  if (
    typeof globalThis.crypto !== 'undefined' &&
    typeof globalThis.crypto.randomUUID === 'function'
  ) {
    return `doc_${globalThis.crypto.randomUUID()}`;
  }
  return `doc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export function isUnsupportedBrowserUrl(url: string): boolean {
  const lower = url.trim().toLowerCase();
  if (!lower) {
    return false;
  }
  if (
    lower.startsWith('chrome://') ||
    lower.startsWith('chrome-extension://') ||
    lower.startsWith('devtools://') ||
    lower.startsWith('edge://') ||
    lower.startsWith('about:') ||
    lower.startsWith('view-source:') ||
    lower.startsWith('chrome-search://')
  ) {
    return true;
  }
  try {
    const parsed = new URL(url);
    if (
      parsed.hostname === 'chromewebstore.google.com' ||
      (parsed.hostname === 'chrome.google.com' &&
        parsed.pathname.startsWith('/webstore'))
    ) {
      return true;
    }
  } catch {
    // Ignore parse error; non-standard URL schemes checked above
  }
  return false;
}

export function mapExecuteScriptError(
  err: unknown,
  tabUrl?: string,
  mode?: ExtractionMode,
): ExtractionErrorInfo {
  const rawMessage = err instanceof Error ? err.message : String(err ?? '');
  const url = tabUrl;

  if (tabUrl && isUnsupportedBrowserUrl(tabUrl)) {
    return {
      code: 'UNSUPPORTED_URL',
      message:
        'Chrome restricts extensions from reading internal browser pages or the Chrome Web Store.',
      url,
    };
  }

  if (
    /extensions\s*gallery\s*cannot\s*be\s*scripted|chrome:\/\/|chrome-extension:\/\/|edge:\/\/|devtools:\/\//i.test(
      rawMessage,
    )
  ) {
    return {
      code: 'UNSUPPORTED_URL',
      message:
        'Chrome restricts extensions from reading internal browser pages or the Chrome Web Store.',
      ...(url ? { url } : {}),
    };
  }

  if (
    /Extensions?Settings|\bpolicy\b|blocked\s+by|cannot\s+be\s+scripted/i.test(
      rawMessage,
    )
  ) {
    return {
      code: 'CORP_POLICY_BLOCKED',
      message:
        mode === 'selection'
          ? 'This page is protected by a Chrome Enterprise ExtensionSettings policy. Right-click your highlighted text and choose "Read selected text aloud", or paste text into the Side Panel.'
          : 'This page is protected by a Chrome Enterprise ExtensionSettings policy. Paste the text directly into the Side Panel instead.',
      ...(url ? { url } : {}),
    };
  }

  if (tabUrl?.startsWith('file://') || /file:\/\//i.test(rawMessage)) {
    return {
      code: 'FILE_ACCESS_REQUIRED',
      message:
        'Chrome blocked access to this local file:// URL. Enable "Allow access to file URLs" on chrome://extensions or drag and drop the file into the Side Panel.',
      ...(url ? { url } : {}),
    };
  }

  if (
    tabUrl === undefined ||
    /Cannot\s+access|Missing\s+host\s+permission|has\s+not\s+been\s+invoked|No\s+tab\s+with\s+id/i.test(
      rawMessage,
    )
  ) {
    return {
      code: 'ACTIVE_TAB_REQUIRED',
      message:
        mode === 'selection'
          ? 'Chrome requires an explicit gesture on the active tab before reading your selection. Right-click your highlighted text and choose "Read selected text aloud", or click the Chrome Reader toolbar icon or press Alt+Shift+R.'
          : 'Click the Chrome Reader toolbar icon, press Alt+Shift+R, or right-click the page to grant temporary activeTab access.',
      ...(url ? { url } : {}),
    };
  }

  return {
    code: 'UNKNOWN',
    message: rawMessage || 'Failed to read the active tab.',
    ...(url ? { url } : {}),
  };
}

function isPermissionOrPolicyError(err: unknown): boolean {
  const rawMessage = err instanceof Error ? err.message : String(err ?? '');
  return (
    /extensions\s*gallery\s*cannot\s*be\s*scripted|chrome:\/\/|chrome-extension:\/\/|edge:\/\/|devtools:\/\//i.test(
      rawMessage,
    ) ||
    /Extensions?Settings|\bpolicy\b|blocked\s+by|cannot\s+be\s+scripted/i.test(
      rawMessage,
    ) ||
    /Cannot\s+access|Missing\s+host\s+permission|has\s+not\s+been\s+invoked|No\s+tab\s+with\s+id/i.test(
      rawMessage,
    )
  );
}

function getNonH1ProseLength(
  blocks: Extract<RawExtractionPayload, { kind: 'blocks' }>['blocks'],
): number {
  return blocks.reduce(
    (sum, block) => (block.kind === 'h1' ? sum : sum + block.text.length),
    0,
  );
}

function selectWinningFrameResult(
  results: Array<{ frameId?: number; result?: RawExtractionPayload }> | undefined,
  options?: { preferRicherSubframe?: boolean },
): { payload: RawExtractionPayload | undefined; frameId: number | null } {
  if (!Array.isArray(results) || results.length === 0) {
    return { payload: undefined, frameId: null };
  }

  const blockFrames = results.filter(
    (
      entry,
    ): entry is {
      frameId?: number;
      result: Extract<RawExtractionPayload, { kind: 'blocks' }>;
    } => entry?.result?.kind === 'blocks' && entry.result.blocks.length > 0,
  );

  if (blockFrames.length > 0) {
    const mainFrame = blockFrames.find((entry) => entry.frameId === 0);
    if (mainFrame) {
      if (options?.preferRicherSubframe) {
        const mainProseLen = getNonH1ProseLength(mainFrame.result.blocks);
        if (mainProseLen < 120) {
          const subFrames = blockFrames.filter((entry) => entry.frameId !== 0);
          if (subFrames.length > 0) {
            let richestSub = subFrames[0];
            let richestProseLen = getNonH1ProseLength(richestSub.result.blocks);
            let richestTotalLen = richestSub.result.blocks.reduce(
              (sum, block) => sum + block.text.length,
              0,
            );
            for (let i = 1; i < subFrames.length; i += 1) {
              const candidate = subFrames[i];
              const candidateProseLen = getNonH1ProseLength(
                candidate.result.blocks,
              );
              const candidateTotalLen = candidate.result.blocks.reduce(
                (sum, block) => sum + block.text.length,
                0,
              );
              if (
                candidateProseLen > richestProseLen ||
                (candidateProseLen === richestProseLen &&
                  candidateTotalLen > richestTotalLen)
              ) {
                richestSub = candidate;
                richestProseLen = candidateProseLen;
                richestTotalLen = candidateTotalLen;
              }
            }
            if (richestProseLen >= 200 && richestProseLen > mainProseLen * 2) {
              return {
                payload: richestSub.result,
                frameId:
                  typeof richestSub.frameId === 'number'
                    ? richestSub.frameId
                    : null,
              };
            }
          }
        }
      }
      return {
        payload: mainFrame.result,
        frameId: 0,
      };
    }

    let best = blockFrames[0];
    let bestTextLen = best.result.blocks.reduce(
      (sum, block) => sum + block.text.length,
      0,
    );
    for (let i = 1; i < blockFrames.length; i += 1) {
      const candidate = blockFrames[i];
      const candidateLen = candidate.result.blocks.reduce(
        (sum, block) => sum + block.text.length,
        0,
      );
      if (candidateLen > bestTextLen) {
        best = candidate;
        bestTextLen = candidateLen;
      }
    }

    return {
      payload: best.result,
      frameId: typeof best.frameId === 'number' ? best.frameId : null,
    };
  }

  const mainEntry = results.find(
    (entry) => entry?.frameId === 0 && entry.result !== undefined,
  );
  if (mainEntry) {
    return {
      payload: mainEntry.result,
      frameId: 0,
    };
  }

  const explicitResultEntry =
    results.find(
      (entry) =>
        entry?.result?.kind === 'error' &&
        entry.result.errorCode === 'EMPTY_CONTENT',
    ) ??
    results.find(
      (entry) =>
        entry?.result?.kind === 'error' &&
        entry.result.errorCode !== 'UNKNOWN',
    ) ??
    results.find((entry) => entry?.result !== undefined);
  if (explicitResultEntry) {
    return {
      payload: explicitResultEntry.result,
      frameId:
        typeof explicitResultEntry.frameId === 'number'
          ? explicitResultEntry.frameId
          : null,
    };
  }

  const first = results[0];
  return {
    payload: first?.result,
    frameId: typeof first?.frameId === 'number' ? first.frameId : null,
  };
}

function toNormalizedAlnum(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

function toNormalizedTokens(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((token) => token.length > 0);
}

function doesExtractedSelectionMatchText(
  blocks: Extract<RawExtractionPayload, { kind: 'blocks' }>['blocks'],
  selectionText: string,
): boolean {
  const extractedClean = cleanSpokenText(blocks.map((b) => b.text).join(' '));
  const selClean = cleanSpokenText(selectionText);
  const extractedAlnum = toNormalizedAlnum(extractedClean);
  const selAlnum = toNormalizedAlnum(selClean);

  if (selAlnum.length === 0 || extractedAlnum.length === 0) {
    return false;
  }
  if (extractedAlnum === selAlnum) {
    return true;
  }

  const selTokens = toNormalizedTokens(selClean);
  const extractedTokens = toNormalizedTokens(extractedClean);
  const extractedCounts = new Map<string, number>();
  for (const tok of extractedTokens) {
    extractedCounts.set(tok, (extractedCounts.get(tok) ?? 0) + 1);
  }
  let matchedTokens = 0;
  for (const tok of selTokens) {
    const remaining = extractedCounts.get(tok) ?? 0;
    if (remaining > 0) {
      matchedTokens += 1;
      extractedCounts.set(tok, remaining - 1);
    }
  }
  const denom = Math.max(selTokens.length, extractedTokens.length);
  const tokenOverlap = denom > 0 ? matchedTokens / denom : 0;

  if (selAlnum.length < 24) {
    return (
      (extractedAlnum.includes(selAlnum) || selAlnum.includes(extractedAlnum)) &&
      tokenOverlap >= 0.6
    );
  }

  return (
    extractedAlnum.includes(selAlnum.slice(0, 24)) || tokenOverlap >= 0.5
  );
}

function isPlainHtmlOrTextFileUrl(url: string): boolean {
  return /\.(?:html?|xhtml|txt|md)(?:[?#]|$)/i.test(url);
}

function cleanPageTitle(rawTitle: string | undefined, fallback: string): string {
  const cleaned = rawTitle?.trim();
  return cleaned && cleaned.length > 0 ? cleaned : fallback;
}

export function createServiceWorkerController(deps: ServiceWorkerDeps = {}) {
  const settingsStore: SettingsStore =
    deps.settingsStore ??
    createSettingsStore(
      typeof chrome !== 'undefined' && chrome.storage?.local
        ? chrome.storage.local
        : undefined,
    );

  const sessionStorage: SessionStorageLike | null =
    deps.sessionStorage !== undefined
      ? deps.sessionStorage
      : typeof chrome !== 'undefined' && chrome.storage?.session
        ? chrome.storage.session
        : null;

  const tabsApi =
    deps.tabs ??
    (typeof chrome !== 'undefined' && chrome.tabs
      ? {
          query: (queryInfo: chrome.tabs.QueryInfo) =>
            chrome.tabs.query(queryInfo) as Promise<TabLike[]>,
          sendMessage: (
            tabId: number,
            message: unknown,
            options?: { frameId?: number },
          ) =>
            options !== undefined
              ? chrome.tabs.sendMessage(tabId, message, options)
              : chrome.tabs.sendMessage(tabId, message),
        }
      : undefined);

  const scriptingApi =
    deps.scripting ??
    (typeof chrome !== 'undefined' && chrome.scripting
      ? (chrome.scripting as unknown as NonNullable<
          ServiceWorkerDeps['scripting']
        >)
      : undefined);

  const sidePanelApi =
    deps.sidePanel ??
    (typeof chrome !== 'undefined' && chrome.sidePanel
      ? {
          open: (options: chrome.sidePanel.OpenOptions) =>
            chrome.sidePanel.open(options),
        }
      : undefined);

  const contextMenusApi =
    deps.contextMenus ??
    (typeof chrome !== 'undefined' && chrome.contextMenus
      ? (chrome.contextMenus as unknown as NonNullable<
          ServiceWorkerDeps['contextMenus']
        >)
      : undefined);

  const offscreenApi =
    deps.offscreen ??
    (typeof chrome !== 'undefined' && chrome.offscreen
      ? (chrome.offscreen as unknown as NonNullable<
          ServiceWorkerDeps['offscreen']
        >)
      : undefined);

  const runtimeApi =
    deps.runtime ??
    (typeof chrome !== 'undefined' && chrome.runtime
      ? (chrome.runtime as unknown as NonNullable<ServiceWorkerDeps['runtime']>)
      : undefined);

  const extensionApi =
    deps.extension ??
    (typeof chrome !== 'undefined' && chrome.extension
      ? (chrome.extension as unknown as NonNullable<
          ServiceWorkerDeps['extension']
        >)
      : undefined);

  const generateDocId = deps.generateDocId ?? defaultGenerateDocId;

  let cachedDoc: DocumentModel | null = null;
  let cachedPlayback: PlaybackState = createInitialPlaybackState();
  let isExtracting = false;
  let extractionError: ExtractionErrorInfo | null = null;
  let extractionNotice: ExtractionErrorInfo | null = null;
  let sourceTabId: number | null = null;
  let sourceFrameId: number | null = null;
  let lastSentHighlightKey: string | null = null;
  let stateEpoch = 0;
  let sessionRestored = false;
  let sessionRestorePromise: Promise<void> | null = null;
  let offscreenCreationInFlight: Promise<void> | null = null;
  let offscreenSyncInFlight: Promise<{
    rehydrated: boolean;
    offscreenState: PlaybackState | null;
  }> | null = null;
  let controlQueue: Promise<void> = Promise.resolve();

  const enqueueControlCommand = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = controlQueue.then(fn, fn);
    controlQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  const broadcastMessage = async (msg: RuntimeMessage): Promise<void> => {
    if (deps.broadcastMessage) {
      await Promise.resolve(deps.broadcastMessage(msg)).catch(() => {});
      return;
    }
    if (!runtimeApi?.sendMessage) {
      return;
    }
    await Promise.resolve(runtimeApi.sendMessage(msg)).catch(() => {});
  };

  const sendOffscreenMessage = async (
    msg: OffscreenMessage,
  ): Promise<OffscreenResponse> => {
    if (deps.sendOffscreenMessage) {
      return deps.sendOffscreenMessage(msg);
    }
    if (!runtimeApi?.sendMessage) {
      return { ok: false, error: 'chrome.runtime.sendMessage unavailable' };
    }
    return (await runtimeApi.sendMessage(msg)) as OffscreenResponse;
  };

  const getSnapshot = (): BackgroundSnapshot => ({
    document: cachedDoc,
    playback: { ...cachedPlayback },
    isExtracting,
    extractionError: extractionError ? { ...extractionError } : null,
    extractionNotice: extractionNotice ? { ...extractionNotice } : null,
  });

  const persistSessionState = async (): Promise<void> => {
    if (!sessionStorage) {
      return;
    }
    try {
      await sessionStorage.set({
        [SESSION_STATE_KEY]: {
          document: cachedDoc,
          playback: cachedPlayback,
          extractionError,
          extractionNotice,
          sourceTabId,
          sourceFrameId,
        },
      });
    } catch {
      // Best effort: ignore session quota / unavailability errors
    }
  };

  const restoreSessionOnce = async (): Promise<void> => {
    if (sessionRestored) {
      return;
    }
    if (sessionRestorePromise) {
      return sessionRestorePromise;
    }
    sessionRestorePromise = (async () => {
      const epochBefore = stateEpoch;
      if (sessionStorage) {
        try {
          const data = await sessionStorage.get(SESSION_STATE_KEY);
          const stored = data?.[SESSION_STATE_KEY] as
            | {
                document?: DocumentModel | null;
                playback?: PlaybackState;
                extractionError?: ExtractionErrorInfo | null;
                extractionNotice?: ExtractionErrorInfo | null;
                sourceTabId?: number | null;
                sourceFrameId?: number | null;
              }
            | undefined;
          if (stateEpoch === epochBefore && stored && typeof stored === 'object') {
            if (stored.document !== undefined) {
              cachedDoc = stored.document;
            }
            if (stored.playback && typeof stored.playback === 'object') {
              cachedPlayback = { ...stored.playback };
            }
            if (stored.extractionError !== undefined) {
              extractionError = stored.extractionError;
            }
            if (stored.extractionNotice !== undefined) {
              extractionNotice = stored.extractionNotice;
            }
            if (stored.sourceTabId !== undefined) {
              sourceTabId =
                typeof stored.sourceTabId === 'number'
                  ? stored.sourceTabId
                  : null;
            }
            if (stored.sourceFrameId !== undefined) {
              sourceFrameId =
                typeof stored.sourceFrameId === 'number'
                  ? stored.sourceFrameId
                  : null;
            }
          }
        } catch {
          // Ignore session read errors
        }
      }
      if (!cachedDoc && stateEpoch === epochBefore) {
        try {
          const settings = await settingsStore.get();
          if (stateEpoch === epochBefore && !cachedDoc) {
            cachedPlayback = {
              ...cachedPlayback,
              speed: settings.playbackSpeed,
            };
          }
        } catch {
          // Ignore settings read errors during early bootstrap
        }
      }
      sessionRestored = true;
    })();

    try {
      await sessionRestorePromise;
    } finally {
      sessionRestorePromise = null;
    }
  };

  const hasOffscreenDocument = async (): Promise<boolean> => {
    if (runtimeApi?.getContexts) {
      try {
        const contexts = await runtimeApi.getContexts({
          contextTypes: ['OFFSCREEN_DOCUMENT'],
        });
        if (Array.isArray(contexts) && contexts.length > 0) {
          return true;
        }
        return false;
      } catch {
        // Fallback below
      }
    }
    if (offscreenApi?.hasDocument) {
      try {
        return await offscreenApi.hasDocument();
      } catch {
        return false;
      }
    }
    return false;
  };

  const ensureOffscreenDocument = async (): Promise<void> => {
    if (offscreenCreationInFlight) {
      return offscreenCreationInFlight;
    }
    offscreenCreationInFlight = (async () => {
      if (await hasOffscreenDocument()) {
        return;
      }
      if (!offscreenApi?.createDocument) {
        throw new Error('chrome.offscreen.createDocument is unavailable');
      }
      const offscreenUrl =
        runtimeApi?.getURL?.('offscreen/offscreen.html') ??
        'offscreen/offscreen.html';
      try {
        await offscreenApi.createDocument({
          url: offscreenUrl,
          reasons: ['AUDIO_PLAYBACK'],
          justification:
            'Play Web Speech read-aloud audio and parse PDFs.',
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/single\s+offscreen/i.test(msg)) {
          if (await hasOffscreenDocument()) {
            return;
          }
          await new Promise((r) => setTimeout(r, 50));
          if (!(await hasOffscreenDocument())) {
            await offscreenApi.createDocument({
              url: offscreenUrl,
              reasons: ['AUDIO_PLAYBACK'],
              justification:
                'Play Web Speech read-aloud audio and parse PDFs.',
            });
          }
          return;
        }
        throw err;
      }
    })();

    try {
      await offscreenCreationInFlight;
    } finally {
      offscreenCreationInFlight = null;
    }
  };

  const sendToContentTab = async (
    tabId: number,
    msg: Extract<RuntimeMessage, { target: 'content' }>,
    frameId: number | null = null,
  ): Promise<boolean> => {
    if (!tabsApi?.sendMessage) {
      return false;
    }
    try {
      const sendPromise =
        frameId !== null && frameId !== undefined
          ? tabsApi.sendMessage(tabId, msg, { frameId })
          : tabsApi.sendMessage(tabId, msg);
      await Promise.resolve(sendPromise);
      return true;
    } catch {
      // Best effort: ignore closed, navigated, or non-listening tabs
      return false;
    }
  };

  const clearPageHighlight = async (
    targetTabId: number | null = sourceTabId,
    docId?: string,
    targetFrameId: number | null = sourceFrameId,
  ): Promise<void> => {
    lastSentHighlightKey = null;
    if (targetTabId === null || targetTabId === undefined) {
      return;
    }
    await sendToContentTab(
      targetTabId,
      {
        target: 'content',
        type: 'CR_HIGHLIGHT_CLEAR',
        ...(docId ? { docId } : {}),
      },
      targetFrameId,
    );
  };

  const computeChunkPositionInBlock = (
    doc: DocumentModel,
    chunk: SpeechChunk,
  ): { startInBlock: number; occurrenceInBlock: number } => {
    const blockText = doc.blocks[chunk.blockIndex]?.text ?? '';
    let searchFrom = 0;
    let occurrenceInBlock = 0;
    let startInBlock = 0;

    for (let i = 0; i < doc.chunks.length; i += 1) {
      const c = doc.chunks[i];
      if (c.blockIndex !== chunk.blockIndex) {
        continue;
      }
      const idx = blockText.indexOf(c.text, searchFrom);
      const resolvedIdx = idx >= 0 ? idx : searchFrom;
      if (c.index === chunk.index) {
        startInBlock = resolvedIdx;
        break;
      }
      if (c.text === chunk.text) {
        occurrenceInBlock += 1;
      }
      if (idx >= 0) {
        searchFrom = idx + c.text.length;
      }
    }

    return { startInBlock, occurrenceInBlock };
  };

  const syncPageHighlightForCurrentState = async (
    settingsOverride?: ExtensionSettings,
  ): Promise<void> => {
    if (sourceTabId === null || !cachedDoc) {
      return;
    }
    if (
      cachedDoc.sourceType !== 'article' &&
      cachedDoc.sourceType !== 'selection'
    ) {
      return;
    }

    const settings = settingsOverride ?? (await settingsStore.get());
    const isActiveStatus =
      cachedPlayback.status === 'playing' ||
      cachedPlayback.status === 'loading' ||
      cachedPlayback.status === 'paused';

    if (
      !settings.pageHighlight ||
      cachedPlayback.docId !== cachedDoc.docId ||
      !isActiveStatus
    ) {
      if (lastSentHighlightKey !== null || !settings.pageHighlight) {
        await clearPageHighlight(sourceTabId, cachedDoc.docId, sourceFrameId);
      }
      return;
    }

    const chunkIdx = Math.max(
      0,
      Math.min(cachedDoc.chunks.length - 1, cachedPlayback.currentChunkIndex),
    );
    const chunk = cachedDoc.chunks[chunkIdx];
    if (!chunk) {
      return;
    }
    const block = cachedDoc.blocks[chunk.blockIndex];
    if (!block) {
      return;
    }

    const key = `${sourceTabId}:${sourceFrameId ?? 0}:${cachedDoc.docId}:${chunk.index}:${settings.autoScroll}`;
    if (key === lastSentHighlightKey) {
      return;
    }

    const { startInBlock, occurrenceInBlock } = computeChunkPositionInBlock(
      cachedDoc,
      chunk,
    );

    const delivered = await sendToContentTab(
      sourceTabId,
      {
        target: 'content',
        type: 'CR_HIGHLIGHT_CHUNK',
        docId: cachedDoc.docId,
        blockIndex: chunk.blockIndex,
        blockText: block.text,
        blockKind: block.kind,
        chunkIndex: chunk.index,
        chunkText: chunk.text,
        chunkStartInBlock: startInBlock,
        chunkOccurrenceInBlock: occurrenceInBlock,
        autoScroll: settings.autoScroll,
      },
      sourceFrameId,
    );
    if (delivered) {
      lastSentHighlightKey = key;
    }
  };

  const applyPlaybackState = async (
    nextPlayback: PlaybackState,
    options: { broadcast?: boolean } = {},
  ): Promise<PlaybackState> => {
    stateEpoch += 1;
    cachedPlayback = { ...nextPlayback };
    await persistSessionState();
    if (options.broadcast !== false) {
      await broadcastMessage({
        target: 'broadcast',
        type: 'EVT_PLAYBACK_STATE',
        playback: { ...cachedPlayback },
      });
    }
    await syncPageHighlightForCurrentState();
    return { ...cachedPlayback };
  };

  const ensureOffscreenSyncedForDoc = async (): Promise<{
    rehydrated: boolean;
    offscreenState: PlaybackState | null;
  }> => {
    if (offscreenSyncInFlight) {
      return offscreenSyncInFlight;
    }

    offscreenSyncInFlight = (async () => {
      await ensureOffscreenDocument();
      let stateRes: OffscreenResponse | null = null;
      try {
        stateRes = await sendOffscreenMessage({
          target: 'offscreen',
          type: 'OFFSCREEN_GET_STATE',
        });
      } catch {
        // Offscreen document may have just closed while getContexts still listed it; retry once
        await new Promise((r) => setTimeout(r, 50));
        await ensureOffscreenDocument();
        stateRes = await sendOffscreenMessage({
          target: 'offscreen',
          type: 'OFFSCREEN_GET_STATE',
        });
      }

      const offscreenState =
        stateRes &&
        'ok' in stateRes &&
        stateRes.ok &&
        'state' in stateRes
          ? stateRes.state
          : null;

      if (cachedDoc && (!offscreenState || offscreenState.docId !== cachedDoc.docId)) {
        const settings = await settingsStore.get();
        const loadRes = await sendOffscreenMessage({
          target: 'offscreen',
          type: 'OFFSCREEN_LOAD_DOC',
          document: cachedDoc,
          settings,
          autoPlay: false,
          initialChunkIndex: cachedPlayback.currentChunkIndex,
          initialSpeed: cachedPlayback.speed,
        });
        const loadedState =
          loadRes && 'ok' in loadRes && loadRes.ok && 'state' in loadRes
            ? loadRes.state
            : null;
        return { rehydrated: true, offscreenState: loadedState };
      }

      return { rehydrated: false, offscreenState };
    })();

    try {
      return await offscreenSyncInFlight;
    } finally {
      offscreenSyncInFlight = null;
    }
  };

  const broadcastSnapshot = async (): Promise<void> => {
    const snap = getSnapshot();
    await broadcastMessage({
      target: 'broadcast',
      type: 'EVT_SNAPSHOT',
      document: snap.document,
      playback: snap.playback,
      isExtracting: snap.isExtracting,
      extractionError: snap.extractionError,
      extractionNotice: snap.extractionNotice ?? null,
    });
  };

  const publishExtractionError = async (
    errInfo: ExtractionErrorInfo,
  ): Promise<void> => {
    stateEpoch += 1;
    isExtracting = false;
    extractionError = { ...errInfo };
    extractionNotice = null;
    await persistSessionState();
    await broadcastMessage({
      target: 'broadcast',
      type: 'EVT_EXTRACTION_STATUS',
      loading: false,
      error: { ...errInfo },
    });
    await broadcastSnapshot();
  };

  const loadDocumentAndPlay = async (
    doc: DocumentModel,
    autoPlay: boolean,
    nextSourceTabId: number | null = null,
    nextSourceFrameId: number | null = null,
    nextExtractionNotice: ExtractionErrorInfo | null = null,
  ): Promise<BackgroundSnapshot> => {
    if (sourceTabId !== null) {
      await clearPageHighlight(sourceTabId, cachedDoc?.docId, sourceFrameId);
    }

    stateEpoch += 1;
    cachedDoc = doc;
    sourceTabId = nextSourceTabId;
    sourceFrameId = nextSourceTabId !== null ? nextSourceFrameId : null;
    lastSentHighlightKey = null;
    isExtracting = false;
    extractionError = null;
    extractionNotice = nextExtractionNotice ? { ...nextExtractionNotice } : null;

    const settings = await settingsStore.get();
    await ensureOffscreenDocument();
    const res = await sendOffscreenMessage({
      target: 'offscreen',
      type: 'OFFSCREEN_LOAD_DOC',
      document: doc,
      settings,
      autoPlay,
      initialChunkIndex: 0,
      initialSpeed: settings.playbackSpeed,
    });

    if (res && 'ok' in res && res.ok && 'state' in res) {
      cachedPlayback = { ...res.state };
    } else {
      cachedPlayback = {
        ...createInitialPlaybackState(settings.playbackSpeed),
        docId: doc.docId,
        totalChunks: doc.chunks.length,
        currentBlockId: doc.chunks[0]?.blockId ?? null,
        currentChunkLang: doc.chunks[0]?.lang ?? null,
      };
    }

    await persistSessionState();
    await broadcastMessage({
      target: 'broadcast',
      type: 'EVT_EXTRACTION_STATUS',
      loading: false,
      error: null,
    });
    await broadcastSnapshot();
    await syncPageHighlightForCurrentState(settings);
    return getSnapshot();
  };

  const buildAndLoadFromBlocks = async (
    payload: Extract<RawExtractionPayload, { kind: 'blocks' }>,
    autoPlay = true,
    nextSourceTabId: number | null = null,
    nextSourceFrameId: number | null = null,
    nextExtractionNotice: ExtractionErrorInfo | null = null,
  ): Promise<void> => {
    if (!payload.blocks || payload.blocks.length === 0) {
      await publishExtractionError({
        code: 'EMPTY_CONTENT',
        message: 'No readable content could be extracted from this source.',
        url: payload.url,
      });
      return;
    }

    const settings = await settingsStore.get();
    const { primaryLanguage, blockLanguages } =
      await detectDocumentAndBlockLanguages(payload.blocks, payload.htmlLang, {
        perParagraph: settings.perParagraphLanguageDetection,
        detectFn: deps.detectLanguage,
      });

    const doc = buildDocumentModel({
      docId: generateDocId(),
      title: payload.title,
      url: payload.url,
      sourceType: payload.sourceType,
      byline: payload.byline,
      blocks: payload.blocks,
      primaryLanguage,
      blockLanguages,
    });

    if (doc.chunks.length === 0) {
      await publishExtractionError({
        code: 'EMPTY_CONTENT',
        message: 'No readable sentences could be parsed from this page.',
        url: payload.url,
      });
      return;
    }

    await loadDocumentAndPlay(
      doc,
      autoPlay,
      nextSourceTabId,
      nextSourceFrameId,
      nextExtractionNotice,
    );
  };

  const buildSelectionFallbackPayload = (
    selectionText: string,
    title: string,
    url: string,
  ): Extract<RawExtractionPayload, { kind: 'blocks' }> => {
    const blocks = splitPlainSelectionToBlocks(selectionText);
    const cleanedTitle = cleanPageTitle(title, 'Selected Text');
    return {
      kind: 'blocks',
      sourceType: 'selection',
      title: cleanedTitle,
      url,
      blocks,
    };
  };

  const queryActiveTab = async (windowId?: number): Promise<TabLike | undefined> => {
    if (!tabsApi?.query) {
      return undefined;
    }
    if (windowId !== undefined) {
      const inWindow = await tabsApi.query({
        active: true,
        windowId,
      });
      if (inWindow && inWindow.length > 0) {
        return inWindow[0];
      }
    }
    const found = await tabsApi.query({
      active: true,
      lastFocusedWindow: true,
    });
    return found?.[0];
  };

  const resolveSelectionFallbackNotice = (
    mapped: ExtractionErrorInfo | null,
    frameId?: number,
  ): ExtractionErrorInfo | null => {
    if (!mapped) {
      return null;
    }
    if (mapped.code === 'CORP_POLICY_BLOCKED') {
      return {
        code: 'CORP_POLICY_BLOCKED',
        message:
          'Chrome Enterprise policy blocked scripting on this host, so headings/lists and in-page highlighting are unavailable. Reading plain selected text instead.',
        ...(mapped.url ? { url: mapped.url } : {}),
      };
    }
    if (
      mapped.code === 'ACTIVE_TAB_REQUIRED' &&
      typeof frameId === 'number' &&
      frameId > 0
    ) {
      return {
        code: 'ACTIVE_TAB_REQUIRED',
        message:
          'This content is inside a cross-origin embedded frame where Chrome restricts direct DOM access, so headings and in-page highlighting are unavailable. Reading plain selected text instead — copy & paste into PDF / Paste for full heading detection.',
        ...(mapped.url ? { url: mapped.url } : {}),
      };
    }
    return null;
  };

  const extractTabUnlocked = async (
    providedTab: TabLike | undefined,
    opts: {
      mode: ExtractionMode;
      selectionText?: string;
      windowId?: number;
      frameId?: number;
    },
  ): Promise<BackgroundSnapshot> => {
    await restoreSessionOnce();

    stateEpoch += 1;
    isExtracting = true;
    extractionError = null;
    extractionNotice = null;
    await broadcastMessage({
      target: 'broadcast',
      type: 'EVT_EXTRACTION_STATUS',
      loading: true,
      error: null,
    });

    let currentTabUrl: string | undefined;
    try {
      const tab = providedTab ?? (await queryActiveTab(opts.windowId));
      const selectionText = opts.selectionText?.trim()
        ? opts.selectionText.trim()
        : undefined;

      if (!tab) {
        if (opts.mode === 'selection' && selectionText) {
          const fallback = buildSelectionFallbackPayload(
            selectionText,
            'Selected Text',
            '',
          );
          await buildAndLoadFromBlocks(fallback, true);
          return getSnapshot();
        }
        await publishExtractionError({
          code: 'NO_ACTIVE_TAB',
          message: 'No active browser tab was found.',
        });
        return getSnapshot();
      }

      const tabUrl = tab.url;
      currentTabUrl = tabUrl;

      // 1. Unsupported browser URLs (only when URL is known; undefined URL attempts scripting -> ACTIVE_TAB_REQUIRED)
      if (tabUrl !== undefined && isUnsupportedBrowserUrl(tabUrl)) {
        await publishExtractionError({
          code: 'UNSUPPORTED_URL',
          message:
            'Chrome restricts extensions from reading internal browser pages or the Chrome Web Store.',
          url: tabUrl,
        });
        return getSnapshot();
      }

      // 2. Context-menu selection fallback on file:// URLs or non-scriptable pages
      if (
        tabUrl?.startsWith('file://') &&
        opts.mode === 'selection' &&
        selectionText
      ) {
        const fallback = buildSelectionFallbackPayload(
          selectionText,
          cleanPageTitle(tab.title, tabUrl),
          tabUrl,
        );
        await buildAndLoadFromBlocks(fallback, true);
        return getSnapshot();
      }

      // 2b. file:// PDFs isolate DOM selection from the Side Panel Selection button
      if (
        tabUrl?.startsWith('file://') &&
        opts.mode === 'selection' &&
        !selectionText &&
        !isPlainHtmlOrTextFileUrl(tabUrl)
      ) {
        await publishExtractionError({
          code: 'EMPTY_CONTENT',
          message:
            'Chrome\'s built-in PDF viewer isolates highlighted text from the Side Panel Selection button. Right-click your highlighted text and choose "Read selected text aloud", or click "Read Page" to read the full PDF.',
          url: tabUrl,
        });
        return getSnapshot();
      }

      // 3. file:// PDFs: route directly via extension origin OFFSCREEN_FETCH_PARSE_PDF
      if (
        tabUrl?.startsWith('file://') &&
        (opts.mode === 'pdf' || !isPlainHtmlOrTextFileUrl(tabUrl))
      ) {
        if (extensionApi?.isAllowedFileSchemeAccess) {
          try {
            const allowed = await extensionApi.isAllowedFileSchemeAccess();
            if (!allowed) {
              await publishExtractionError({
                code: 'FILE_ACCESS_REQUIRED',
                message:
                  'Chrome blocked access to this local file:// PDF. Enable "Allow access to file URLs" in extension details or drag and drop the PDF into the Side Panel.',
                url: tabUrl,
              });
              return getSnapshot();
            }
          } catch {
            // Proceed to offscreen fetch which also maps file:// errors cleanly
          }
        }

        try {
          await ensureOffscreenDocument();
          const pdfRes = await sendOffscreenMessage({
            target: 'offscreen',
            type: 'OFFSCREEN_FETCH_PARSE_PDF',
            title: cleanPageTitle(tab.title, tabUrl),
            url: tabUrl,
          });
          if (pdfRes && 'kind' in pdfRes) {
            if (pdfRes.kind === 'error') {
              await publishExtractionError({
                code: pdfRes.errorCode,
                message: pdfRes.message,
                url: pdfRes.url ?? tabUrl,
              });
              return getSnapshot();
            }
            if (pdfRes.kind === 'blocks') {
              await buildAndLoadFromBlocks(pdfRes, true);
              return getSnapshot();
            }
          }
          await publishExtractionError({
            code: 'PDF_FETCH_FAILED',
            message: 'Failed to parse local file:// PDF.',
            url: tabUrl,
          });
          return getSnapshot();
        } catch (err) {
          await publishExtractionError({
            code: 'FILE_ACCESS_REQUIRED',
            message:
              err instanceof Error
                ? err.message
                : 'Unable to access local file:// PDF.',
            url: tabUrl,
          });
          return getSnapshot();
        }
      }

      // 4. Inject extract-injected.js and execute __chromeReaderExtract in active tab
      if (tab.id === undefined || !scriptingApi?.executeScript) {
        if (opts.mode === 'selection' && selectionText) {
          const fallback = buildSelectionFallbackPayload(
            selectionText,
            cleanPageTitle(tab.title, tabUrl ?? 'Selected Text'),
            tabUrl ?? '',
          );
          await buildAndLoadFromBlocks(fallback, true);
          return getSnapshot();
        }
        await publishExtractionError({
          code: tabUrl === undefined ? 'ACTIVE_TAB_REQUIRED' : 'NO_ACTIVE_TAB',
          message:
            tabUrl === undefined
              ? opts.mode === 'selection'
                ? 'Chrome requires an explicit gesture on the active tab before reading your selection. Right-click your highlighted text and choose "Read selected text aloud", or click the Chrome Reader toolbar icon or press Alt+Shift+R.'
                : 'Click the Chrome Reader toolbar icon, press Alt+Shift+R, or right-click the page to grant activeTab access.'
              : 'This tab cannot be scripted.',
          ...(tabUrl ? { url: tabUrl } : {}),
        });
        return getSnapshot();
      }

      let payload: RawExtractionPayload | undefined;
      let winningFrameId: number | null = null;
      let fallbackPermissionError: ExtractionErrorInfo | null = null;
      try {
        const executeInTarget = async (target: {
          tabId: number;
          allFrames?: boolean;
          frameIds?: number[];
        }): Promise<Array<{ frameId?: number; result?: RawExtractionPayload }>> => {
          await scriptingApi.executeScript({
            target,
            files: ['content/extract-injected.js'],
          });

          return scriptingApi.executeScript<
            [{ mode: ExtractionMode; selectionText?: string }],
            RawExtractionPayload
          >({
            target,
            func: async (injectOpts) => {
              const fn = (
                globalThis as {
                  __chromeReaderExtract?: (o?: {
                    mode?: ExtractionMode;
                    selectionText?: string;
                  }) => Promise<RawExtractionPayload>;
                }
              ).__chromeReaderExtract;
              if (typeof fn !== 'function') {
                return {
                  kind: 'error',
                  errorCode: 'UNKNOWN',
                  message: 'Content extractor failed to register.',
                };
              }
              return fn(injectOpts);
            },
            args: [
              {
                mode: opts.mode,
                ...(opts.mode !== 'selection' && selectionText !== undefined
                  ? { selectionText }
                  : {}),
              },
            ],
          });
        };

        const executeTopLevelTabWithRicherSubframeFallback = async (): Promise<{
          payload: RawExtractionPayload | undefined;
          frameId: number | null;
        }> => {
          const results = await executeInTarget({ tabId: tab.id! });
          let nextSelected = selectWinningFrameResult(results);
          const isEmptyOrError =
            !nextSelected.payload ||
            (nextSelected.payload.kind === 'error' &&
              nextSelected.payload.errorCode === 'EMPTY_CONTENT');
          const isSparseArticleShell =
            nextSelected.payload?.kind === 'blocks' &&
            nextSelected.payload.sourceType === 'article' &&
            nextSelected.payload.blocks.length <= 1 &&
            nextSelected.payload.blocks.reduce(
              (sum, b) => sum + b.text.length,
              0,
            ) < 120;

          if (isEmptyOrError || isSparseArticleShell) {
            try {
              const allFrameResults = await executeInTarget({
                tabId: tab.id!,
                allFrames: true,
              });
              const allFrameSelected = selectWinningFrameResult(
                allFrameResults,
                { preferRicherSubframe: true },
              );
              if (
                allFrameSelected.payload?.kind === 'blocks' &&
                allFrameSelected.payload.blocks.length > 0
              ) {
                nextSelected = allFrameSelected;
              }
            } catch {
              // Best-effort subframe fallback: keep top-frame result on error
            }
          }
          return nextSelected;
        };

        let selected: {
          payload: RawExtractionPayload | undefined;
          frameId: number | null;
        };
        if (opts.mode === 'selection') {
          const selectMatchingSelectionFrame = (
            frameResults: Array<{
              frameId?: number;
              result?: RawExtractionPayload;
            }>,
          ): { payload: RawExtractionPayload | undefined; frameId: number | null } => {
            if (!selectionText) {
              return selectWinningFrameResult(frameResults);
            }
            const filtered = frameResults.filter(
              (entry) =>
                entry?.result?.kind !== 'blocks' ||
                doesExtractedSelectionMatchText(
                  entry.result.blocks,
                  selectionText,
                ),
            );
            return selectWinningFrameResult(filtered);
          };

          if (typeof opts.frameId === 'number') {
            let results: Array<{
              frameId?: number;
              result?: RawExtractionPayload;
            }>;
            let fellBackToMainFrame = false;
            try {
              results = await executeInTarget({
                tabId: tab.id,
                frameIds: [opts.frameId],
              });
            } catch (err) {
              if (isPermissionOrPolicyError(err)) {
                if (opts.frameId > 0 && tabUrl !== undefined) {
                  fallbackPermissionError = mapExecuteScriptError(
                    err,
                    tabUrl,
                    opts.mode,
                  );
                  fellBackToMainFrame = true;
                  results = await executeInTarget({ tabId: tab.id });
                } else {
                  throw err;
                }
              } else {
                fellBackToMainFrame = true;
                results = await executeInTarget({ tabId: tab.id });
              }
            }

            selected = fellBackToMainFrame
              ? selectMatchingSelectionFrame(results)
              : selectWinningFrameResult(results);

            if (
              fellBackToMainFrame &&
              selectionText &&
              selected.payload?.kind !== 'blocks' &&
              !selected.payload
            ) {
              selected = {
                payload: {
                  kind: 'error',
                  errorCode: 'EMPTY_CONTENT',
                  message: 'No readable text is currently selected on this page.',
                },
                frameId: selected.frameId,
              };
            }

            const needsAllFramesRescue =
              !fellBackToMainFrame &&
              tabUrl !== undefined &&
              (!selected.payload ||
                (selected.payload.kind === 'error' &&
                  selected.payload.errorCode === 'EMPTY_CONTENT'));

            if (needsAllFramesRescue) {
              try {
                const allFrameResults = await executeInTarget({
                  tabId: tab.id,
                  allFrames: true,
                });
                const allFrameSelected =
                  selectMatchingSelectionFrame(allFrameResults);
                if (
                  allFrameSelected.payload?.kind === 'blocks' &&
                  allFrameSelected.payload.blocks.length > 0
                ) {
                  selected = allFrameSelected;
                }
              } catch {
                // Best-effort allFrames rescue: keep initial frame result on error
              }
            }
          } else {
            let results: Array<{
              frameId?: number;
              result?: RawExtractionPayload;
            }>;
            try {
              results = await executeInTarget({
                tabId: tab.id,
                allFrames: true,
              });
            } catch (err) {
              if (isPermissionOrPolicyError(err)) {
                if (tabUrl !== undefined) {
                  fallbackPermissionError = mapExecuteScriptError(
                    err,
                    tabUrl,
                    opts.mode,
                  );
                  results = await executeInTarget({ tabId: tab.id });
                } else {
                  throw err;
                }
              } else {
                results = await executeInTarget({ tabId: tab.id });
              }
            }
            selected = selectWinningFrameResult(results);
          }
        } else if (typeof opts.frameId === 'number' && opts.frameId > 0) {
          try {
            const results = await executeInTarget({
              tabId: tab.id,
              frameIds: [opts.frameId],
            });
            selected = selectWinningFrameResult(results);
          } catch (err) {
            if (isPermissionOrPolicyError(err) && tabUrl === undefined) {
              throw err;
            }
            selected = await executeTopLevelTabWithRicherSubframeFallback();
          }
        } else {
          selected = await executeTopLevelTabWithRicherSubframeFallback();
        }

        payload = selected.payload;
        winningFrameId = selected.frameId;
      } catch (err) {
        const mapped = mapExecuteScriptError(err, tabUrl, opts.mode);
        if (opts.mode === 'selection' && selectionText) {
          const fallback = buildSelectionFallbackPayload(
            selectionText,
            cleanPageTitle(tab.title, tabUrl ?? 'Selected Text'),
            tabUrl ?? '',
          );
          const notice = resolveSelectionFallbackNotice(
            fallbackPermissionError ?? mapped,
            opts.frameId,
          );
          await buildAndLoadFromBlocks(fallback, true, null, null, notice);
          return getSnapshot();
        }
        await publishExtractionError(mapped);
        return getSnapshot();
      }

      if (!payload) {
        if (opts.mode === 'selection' && selectionText) {
          const fallback = buildSelectionFallbackPayload(
            selectionText,
            cleanPageTitle(tab.title, tabUrl ?? 'Selected Text'),
            tabUrl ?? '',
          );
          const notice = resolveSelectionFallbackNotice(
            fallbackPermissionError,
            opts.frameId,
          );
          await buildAndLoadFromBlocks(fallback, true, null, null, notice);
          return getSnapshot();
        }
        if (fallbackPermissionError) {
          await publishExtractionError(fallbackPermissionError);
          return getSnapshot();
        }
        await publishExtractionError({
          code: tabUrl === undefined ? 'ACTIVE_TAB_REQUIRED' : 'EMPTY_CONTENT',
          message:
            tabUrl === undefined
              ? opts.mode === 'selection'
                ? 'Chrome requires an explicit gesture on the active tab before reading your selection. Right-click your highlighted text and choose "Read selected text aloud", or click the Chrome Reader toolbar icon or press Alt+Shift+R.'
                : 'Click the Chrome Reader toolbar icon or right-click to grant activeTab access.'
              : 'No readable content returned from page.',
          ...(tabUrl ? { url: tabUrl } : {}),
        });
        return getSnapshot();
      }

      if (payload.kind === 'pdf_bytes') {
        try {
          await ensureOffscreenDocument();
          const parsedPdf = await sendOffscreenMessage({
            target: 'offscreen',
            type: 'OFFSCREEN_PARSE_PDF',
            title: payload.title,
            url: payload.url,
            base64: payload.base64,
          });
          if (parsedPdf && 'kind' in parsedPdf) {
            payload = parsedPdf;
          } else {
            await publishExtractionError({
              code: 'PDF_FETCH_FAILED',
              message: 'Offscreen PDF parser failed to decode this PDF.',
              url: payload.url,
            });
            return getSnapshot();
          }
        } catch (err) {
          await publishExtractionError({
            code: 'PDF_FETCH_FAILED',
            message:
              err instanceof Error
                ? `Failed to parse PDF: ${err.message}`
                : 'Failed to parse PDF.',
            url: payload.url,
          });
          return getSnapshot();
        }
      }

      if (payload.kind === 'error') {
        if (opts.mode === 'selection' && selectionText) {
          const fallback = buildSelectionFallbackPayload(
            selectionText,
            cleanPageTitle(tab.title, tabUrl ?? 'Selected Text'),
            tabUrl ?? '',
          );
          const notice = resolveSelectionFallbackNotice(
            fallbackPermissionError,
            opts.frameId,
          );
          await buildAndLoadFromBlocks(fallback, true, null, null, notice);
          return getSnapshot();
        }
        if (fallbackPermissionError && payload.errorCode === 'EMPTY_CONTENT') {
          await publishExtractionError(fallbackPermissionError);
          return getSnapshot();
        }
        await publishExtractionError({
          code: payload.errorCode,
          message: payload.message,
          ...(payload.url || tabUrl ? { url: payload.url ?? tabUrl } : {}),
        });
        return getSnapshot();
      }

      if (payload.kind === 'blocks') {
        const liveHighlightTabId =
          tab.id !== undefined &&
          (payload.sourceType === 'article' || payload.sourceType === 'selection')
            ? tab.id
            : null;
        const liveHighlightFrameId =
          liveHighlightTabId !== null ? (winningFrameId ?? 0) : null;

        if (liveHighlightTabId !== null && scriptingApi?.insertCSS) {
          const targetFrameId = liveHighlightFrameId ?? 0;
          const cssTarget = {
            tabId: liveHighlightTabId,
            frameIds: [targetFrameId],
          };
          if (scriptingApi.removeCSS) {
            await scriptingApi
              .removeCSS({
                target: cssTarget,
                css: PAGE_HIGHLIGHT_CSS,
                origin: 'USER',
              })
              .catch(() => {});
          }
          await scriptingApi
            .insertCSS({
              target: cssTarget,
              css: PAGE_HIGHLIGHT_CSS,
              origin: 'USER',
            })
            .catch(() => {});
        }

        await buildAndLoadFromBlocks(
          payload,
          true,
          liveHighlightTabId,
          liveHighlightFrameId,
          null,
        );
        return getSnapshot();
      }

      return getSnapshot();
    } catch (err) {
      await publishExtractionError({
        code: 'UNKNOWN',
        message:
          err instanceof Error
            ? err.message
            : String(err ?? 'Failed to extract content from the active tab.'),
        ...(currentTabUrl ? { url: currentTabUrl } : {}),
      });
      return getSnapshot();
    }
  };

  const openSidePanelSync = (tab?: TabLike): void => {
    if (!sidePanelApi?.open || !tab) {
      return;
    }
    const target =
      typeof tab.windowId === 'number' && tab.windowId >= 0
        ? { windowId: tab.windowId }
        : typeof tab.id === 'number' && tab.id >= 0
          ? { tabId: tab.id }
          : null;
    if (!target) {
      return;
    }
    try {
      void Promise.resolve(sidePanelApi.open(target)).catch(() => {});
    } catch {
      // Ignore sync open errors
    }
  };

  const playFromChunk = async (fromChunkIndex?: number): Promise<PlaybackState> => {
    await restoreSessionOnce();
    if (!cachedDoc || cachedDoc.chunks.length === 0) {
      return { ...cachedPlayback };
    }
    await ensureOffscreenSyncedForDoc();
    const res = await sendOffscreenMessage({
      target: 'offscreen',
      type: 'OFFSCREEN_PLAY',
      ...(fromChunkIndex !== undefined ? { fromChunkIndex } : {}),
    });
    if (res && 'ok' in res && res.ok && 'state' in res) {
      return applyPlaybackState(res.state);
    }
    return { ...cachedPlayback };
  };

  const pausePlayback = async (): Promise<PlaybackState> => {
    await restoreSessionOnce();
    if (!cachedDoc) {
      return { ...cachedPlayback };
    }
    const sync = await ensureOffscreenSyncedForDoc();
    if (sync.rehydrated) {
      return applyPlaybackState({
        ...cachedPlayback,
        status: 'paused',
      });
    }
    const res = await sendOffscreenMessage({
      target: 'offscreen',
      type: 'OFFSCREEN_PAUSE',
    });
    if (res && 'ok' in res && res.ok && 'state' in res) {
      return applyPlaybackState(res.state);
    }
    return { ...cachedPlayback };
  };

  const resumePlayback = async (): Promise<PlaybackState> => {
    await restoreSessionOnce();
    if (!cachedDoc || cachedDoc.chunks.length === 0) {
      return { ...cachedPlayback };
    }
    const sync = await ensureOffscreenSyncedForDoc();
    const offscreenStatus = sync.offscreenState?.status ?? 'idle';

    // HybridTtsEngine.loadDocument() initializes status='idle' and resume() only acts on 'paused'.
    // When offscreen restarted / was freshly rehydrated, restart at cached chunk via OFFSCREEN_PLAY.
    if (sync.rehydrated || offscreenStatus !== 'paused') {
      const res = await sendOffscreenMessage({
        target: 'offscreen',
        type: 'OFFSCREEN_PLAY',
        fromChunkIndex: cachedPlayback.currentChunkIndex,
      });
      if (res && 'ok' in res && res.ok && 'state' in res) {
        return applyPlaybackState(res.state);
      }
      return { ...cachedPlayback };
    }

    const res = await sendOffscreenMessage({
      target: 'offscreen',
      type: 'OFFSCREEN_RESUME',
    });
    if (res && 'ok' in res && res.ok && 'state' in res) {
      return applyPlaybackState(res.state);
    }
    return { ...cachedPlayback };
  };

  const stopPlayback = async (): Promise<PlaybackState> => {
    await restoreSessionOnce();
    if (!cachedDoc) {
      return { ...cachedPlayback };
    }
    await ensureOffscreenSyncedForDoc();
    const res = await sendOffscreenMessage({
      target: 'offscreen',
      type: 'OFFSCREEN_STOP',
    });
    if (res && 'ok' in res && res.ok && 'state' in res) {
      return applyPlaybackState(res.state);
    }
    return { ...cachedPlayback };
  };

  const seekChunkAndSync = async (
    chunkIndex: number,
    autoPlay: boolean,
  ): Promise<PlaybackState> => {
    await restoreSessionOnce();
    if (!cachedDoc || cachedDoc.chunks.length === 0) {
      return { ...cachedPlayback };
    }
    await ensureOffscreenSyncedForDoc();
    const res = await sendOffscreenMessage({
      target: 'offscreen',
      type: 'OFFSCREEN_SEEK_CHUNK',
      chunkIndex,
      autoPlay,
    });
    if (res && 'ok' in res && res.ok && 'state' in res) {
      return applyPlaybackState(res.state);
    }
    return { ...cachedPlayback };
  };

  const nextSentence = async (): Promise<PlaybackState> => {
    await restoreSessionOnce();
    if (!cachedDoc || cachedDoc.chunks.length === 0) {
      return { ...cachedPlayback };
    }
    if (cachedPlayback.currentChunkIndex >= cachedDoc.chunks.length - 1) {
      return { ...cachedPlayback };
    }
    const targetIdx = cachedPlayback.currentChunkIndex + 1;
    const autoPlay =
      cachedPlayback.status === 'playing' || cachedPlayback.status === 'loading';
    return seekChunkAndSync(targetIdx, autoPlay);
  };

  const prevSentence = async (): Promise<PlaybackState> => {
    await restoreSessionOnce();
    if (!cachedDoc || cachedDoc.chunks.length === 0) {
      return { ...cachedPlayback };
    }
    const targetIdx = Math.max(0, cachedPlayback.currentChunkIndex - 1);
    const autoPlay =
      cachedPlayback.status === 'playing' || cachedPlayback.status === 'loading';
    return seekChunkAndSync(targetIdx, autoPlay);
  };

  const nextParagraph = async (): Promise<PlaybackState> => {
    await restoreSessionOnce();
    if (!cachedDoc || cachedDoc.chunks.length === 0) {
      return { ...cachedPlayback };
    }
    const currentChunk = cachedDoc.chunks[cachedPlayback.currentChunkIndex];
    if (!currentChunk) {
      return { ...cachedPlayback };
    }
    const nextPara = cachedDoc.chunks.find(
      (c) => c.blockIndex > currentChunk.blockIndex,
    );
    if (!nextPara) {
      return { ...cachedPlayback };
    }
    const autoPlay =
      cachedPlayback.status === 'playing' || cachedPlayback.status === 'loading';
    return seekChunkAndSync(nextPara.index, autoPlay);
  };

  const prevParagraph = async (): Promise<PlaybackState> => {
    await restoreSessionOnce();
    if (!cachedDoc || cachedDoc.chunks.length === 0) {
      return { ...cachedPlayback };
    }
    const currentChunk = cachedDoc.chunks[cachedPlayback.currentChunkIndex];
    if (!currentChunk) {
      return { ...cachedPlayback };
    }
    const targetBlockIndex = Math.max(0, currentChunk.blockIndex - 1);
    const targetChunk = cachedDoc.chunks.find(
      (c) => c.blockIndex === targetBlockIndex,
    );
    const targetIdx = targetChunk ? targetChunk.index : 0;
    const autoPlay =
      cachedPlayback.status === 'playing' || cachedPlayback.status === 'loading';
    return seekChunkAndSync(targetIdx, autoPlay);
  };

  const jumpToBlock = async (
    blockId: string,
    autoPlay = true,
  ): Promise<PlaybackState> => {
    await restoreSessionOnce();
    if (!cachedDoc || cachedDoc.chunks.length === 0) {
      return { ...cachedPlayback };
    }
    const targetChunk = cachedDoc.chunks.find((c) => c.blockId === blockId);
    if (!targetChunk) {
      return { ...cachedPlayback };
    }
    return seekChunkAndSync(targetChunk.index, autoPlay);
  };

  const setSpeed = async (speed: number): Promise<PlaybackState> => {
    await restoreSessionOnce();
    const clamped = clampSpeed(speed);
    await settingsStore.update({ playbackSpeed: clamped });

    if (cachedDoc) {
      await ensureOffscreenSyncedForDoc();
      const res = await sendOffscreenMessage({
        target: 'offscreen',
        type: 'OFFSCREEN_SET_SPEED',
        speed: clamped,
      });
      if (res && 'ok' in res && res.ok && 'state' in res) {
        return applyPlaybackState(res.state);
      }
    }

    return applyPlaybackState({
      ...cachedPlayback,
      speed: clamped,
    });
  };

  const updateSettings = async (
    partial: Partial<ExtensionSettings>,
  ): Promise<{ settings: ExtensionSettings; state: PlaybackState }> => {
    await restoreSessionOnce();
    const updated = await settingsStore.update(partial);

    if (
      partial.pageHighlight !== undefined ||
      partial.autoScroll !== undefined
    ) {
      lastSentHighlightKey = null;
    }

    if (cachedDoc) {
      await ensureOffscreenSyncedForDoc();
      const res = await sendOffscreenMessage({
        target: 'offscreen',
        type: 'OFFSCREEN_UPDATE_SETTINGS',
        settings: updated,
      });
      if (res && 'ok' in res && res.ok && 'state' in res) {
        const state = await applyPlaybackState(res.state);
        return { settings: updated, state };
      }
    } else if (await hasOffscreenDocument()) {
      await sendOffscreenMessage({
        target: 'offscreen',
        type: 'OFFSCREEN_UPDATE_SETTINGS',
        settings: updated,
      });
    }

    const nextPlayback = {
      ...cachedPlayback,
      speed: updated.playbackSpeed,
    };
    await applyPlaybackState(nextPlayback);
    return { settings: updated, state: nextPlayback };
  };

  const listVoices = async (): Promise<VoiceInfo[]> => {
    await restoreSessionOnce();
    const settings = await settingsStore.get();
    const wasAlreadyRunning = await hasOffscreenDocument();
    await ensureOffscreenDocument();
    if (!wasAlreadyRunning || !cachedDoc) {
      await sendOffscreenMessage({
        target: 'offscreen',
        type: 'OFFSCREEN_UPDATE_SETTINGS',
        settings,
      });
    }
    const res = await sendOffscreenMessage({
      target: 'offscreen',
      type: 'OFFSCREEN_LIST_VOICES',
    });
    if (res && 'ok' in res && res.ok && 'voices' in res) {
      return res.voices;
    }
    return [];
  };

  const extractTab = (
    providedTab: TabLike | undefined,
    opts: {
      mode: ExtractionMode;
      selectionText?: string;
      windowId?: number;
      frameId?: number;
    },
  ): Promise<BackgroundSnapshot> =>
    enqueueControlCommand(() => extractTabUnlocked(providedTab, opts));

  const setupContextMenus = async (): Promise<void> => {
    if (!contextMenusApi?.create) {
      return;
    }
    if (contextMenusApi.removeAll) {
      try {
        await contextMenusApi.removeAll();
      } catch {
        // Ignore removeAll failures
      }
    }

    const items = [
      {
        id: MENU_ID_READ_SELECTION,
        title: 'Read selected text aloud',
        contexts: ['selection'],
      },
      {
        id: MENU_ID_READ_PAGE,
        title: 'Read page aloud',
        contexts: ['page', 'frame'],
      },
      {
        id: MENU_ID_OPEN_PANEL,
        title: 'Open Chrome Reader Side Panel',
        contexts: ['action'],
      },
    ];

    for (const item of items) {
      try {
        contextMenusApi.create(item, () => {
          // Consume chrome.runtime.lastError cleanly if duplicate
          void runtimeApi?.lastError;
        });
      } catch {
        // Ignore duplicate creation errors
      }
    }
  };

  const handleActionClicked = async (tab?: TabLike): Promise<BackgroundSnapshot> => {
    // CRITICAL: Must call sidePanel.open synchronously before any await to preserve user gesture!
    openSidePanelSync(tab);
    return extractTab(tab, { mode: 'auto' });
  };

  const handleContextMenuClicked = async (
    info: {
      menuItemId?: string | number;
      selectionText?: string;
      frameId?: number;
    },
    tab?: TabLike,
  ): Promise<BackgroundSnapshot> => {
    // CRITICAL: Must call sidePanel.open synchronously before any await!
    openSidePanelSync(tab);

    const menuId = String(info?.menuItemId ?? '');
    if (menuId === MENU_ID_OPEN_PANEL) {
      await restoreSessionOnce();
      return getSnapshot();
    }
    if (menuId === MENU_ID_READ_SELECTION) {
      return extractTab(tab, {
        mode: 'selection',
        selectionText: info.selectionText,
        ...(typeof info.frameId === 'number' ? { frameId: info.frameId } : {}),
      });
    }
    if (menuId === MENU_ID_READ_PAGE) {
      return extractTab(tab, {
        mode: 'article',
        ...(typeof info.frameId === 'number' ? { frameId: info.frameId } : {}),
      });
    }
    await restoreSessionOnce();
    return getSnapshot();
  };

  const handleCommand = (command: string): Promise<void> =>
    enqueueControlCommand(async () => {
      await restoreSessionOnce();
      switch (command) {
        case 'toggle-play-pause': {
          if (!cachedDoc || cachedDoc.chunks.length === 0) {
            return;
          }
          if (
            cachedPlayback.status === 'playing' ||
            cachedPlayback.status === 'loading'
          ) {
            await pausePlayback();
          } else if (cachedPlayback.status === 'paused') {
            await resumePlayback();
          } else if (cachedPlayback.status === 'completed') {
            await playFromChunk(0);
          } else {
            await playFromChunk(cachedPlayback.currentChunkIndex);
          }
          break;
        }
        case 'next-chunk': {
          await nextSentence();
          break;
        }
        case 'prev-chunk': {
          await prevSentence();
          break;
        }
        default:
          break;
      }
    });

  const handleBroadcastEvent = (message: RuntimeMessage): Promise<void> => {
    if (message.target !== 'broadcast' || message.type !== 'EVT_PLAYBACK_STATE') {
      return Promise.resolve();
    }
    return enqueueControlCommand(async () => {
      await restoreSessionOnce();
      if (!cachedDoc || message.playback.docId !== cachedDoc.docId) {
        return;
      }
      stateEpoch += 1;
      cachedPlayback = { ...message.playback };
      await persistSessionState();
      await syncPageHighlightForCurrentState();
    });
  };

  const handleMessage = async (
    msg: BackgroundCommand,
  ): Promise<BackgroundResponse> => {
    switch (msg.type) {
      case 'CMD_GET_SNAPSHOT':
        await restoreSessionOnce();
        return { ok: true, snapshot: getSnapshot() };

      case 'CMD_EXTRACT_ACTIVE_TAB': {
        const snapshot = await extractTab(undefined, {
          mode: msg.mode,
          ...(msg.windowId !== undefined ? { windowId: msg.windowId } : {}),
        });
        return { ok: true, snapshot };
      }

      case 'CMD_LOAD_DOCUMENT':
        return enqueueControlCommand(async () => {
          await restoreSessionOnce();
          stateEpoch += 1;
          extractionError = null;
          extractionNotice = null;
          isExtracting = false;
          const snapshot = await loadDocumentAndPlay(msg.document, msg.autoPlay);
          return { ok: true, snapshot };
        });

      case 'CMD_PLAY':
        return enqueueControlCommand(async () => {
          const state = await playFromChunk(msg.fromChunkIndex);
          return { ok: true, state };
        });

      case 'CMD_PAUSE':
        return enqueueControlCommand(async () => {
          const state = await pausePlayback();
          return { ok: true, state };
        });

      case 'CMD_RESUME':
        return enqueueControlCommand(async () => {
          const state = await resumePlayback();
          return { ok: true, state };
        });

      case 'CMD_STOP':
        return enqueueControlCommand(async () => {
          const state = await stopPlayback();
          return { ok: true, state };
        });

      case 'CMD_NEXT_SENTENCE':
        return enqueueControlCommand(async () => {
          const state = await nextSentence();
          return { ok: true, state };
        });

      case 'CMD_PREV_SENTENCE':
        return enqueueControlCommand(async () => {
          const state = await prevSentence();
          return { ok: true, state };
        });

      case 'CMD_NEXT_PARAGRAPH':
        return enqueueControlCommand(async () => {
          const state = await nextParagraph();
          return { ok: true, state };
        });

      case 'CMD_PREV_PARAGRAPH':
        return enqueueControlCommand(async () => {
          const state = await prevParagraph();
          return { ok: true, state };
        });

      case 'CMD_JUMP_TO_BLOCK':
        return enqueueControlCommand(async () => {
          const state = await jumpToBlock(msg.blockId, msg.autoPlay ?? true);
          return { ok: true, state };
        });

      case 'CMD_SET_SPEED':
        return enqueueControlCommand(async () => {
          const state = await setSpeed(msg.speed);
          return { ok: true, state };
        });

      case 'CMD_UPDATE_SETTINGS':
        return enqueueControlCommand(async () => {
          const { settings } = await updateSettings(msg.settings);
          return { ok: true, settings };
        });

      case 'CMD_LIST_VOICES': {
        const voices = await listVoices();
        return { ok: true, voices };
      }

      default:
        return {
          ok: false,
          error: `Unsupported background command: ${String((msg as { type?: unknown }).type)}`,
        };
    }
  };

  return {
    setupContextMenus,
    handleActionClicked,
    handleContextMenuClicked,
    handleCommand,
    handleBroadcastEvent,
    handleMessage,
    ensureOffscreenDocument,
    extractTab,
    getSnapshot,
    restoreSessionOnce,
  };
}

// Auto-register Chrome MV3 listeners when executing in Extension Service Worker context
if (typeof chrome !== 'undefined' && chrome.runtime?.onInstalled) {
  const controller = createServiceWorkerController();

  chrome.runtime.onInstalled.addListener(() => {
    void controller.setupContextMenus();
  });

  if (chrome.action?.onClicked) {
    chrome.action.onClicked.addListener((tab) => {
      void controller.handleActionClicked(tab as TabLike);
    });
  }

  if (chrome.contextMenus?.onClicked) {
    chrome.contextMenus.onClicked.addListener((info, tab) => {
      void controller.handleContextMenuClicked(
        info as {
          menuItemId?: string | number;
          selectionText?: string;
          frameId?: number;
        },
        tab as TabLike | undefined,
      );
    });
  }

  if (chrome.commands?.onCommand) {
    chrome.commands.onCommand.addListener((command) => {
      void controller.handleCommand(command);
    });
  }

  if (chrome.runtime?.onMessage) {
    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (!message || typeof message !== 'object') {
        return false;
      }
      const target = (message as { target?: unknown }).target;
      if (target === 'broadcast') {
        void controller.handleBroadcastEvent(message as RuntimeMessage);
        return false;
      }
      if (target !== 'background') {
        return false;
      }

      void controller
        .handleMessage(message as BackgroundCommand)
        .then((res) => sendResponse(res))
        .catch((err) => {
          sendResponse({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        });
      return true;
    });
  }
}
