import * as pdfjsLib from '../vendor/pdfjs/pdf.min.mjs';
import { extractFromPlainText } from '../extraction/paste-extractor.js';
import { extractPdfFromBytes } from '../extraction/pdf-extractor.js';
import { detectDocumentAndBlockLanguages } from '../language/language-detector.js';
import { buildDocumentModel } from '../parsing/prosody-builder.js';
import {
  SETTINGS_STORAGE_KEY,
  SPEED_STEP,
  clampSpeed,
} from '../shared/constants.js';
import { createSettingsStore, normalizeSettings } from '../shared/storage.js';
import type {
  DocumentModel,
  ExtensionSettings,
  PlaybackState,
  RuntimeMessage,
  SpeechChunk,
  ThemeMode,
  VoiceInfo,
} from '../shared/types.js';
import type {
  BackgroundResponse,
  BackgroundSnapshot,
} from '../background/service-worker.js';
import {
  buildLanguageDropdownList,
  buildOutlineViewItems,
  clearVoiceOverrideForLanguage,
  createInitialUiState,
  doesVoiceMatchLanguage,
  formatErrorCard,
  formatSourceLabel,
  formatTimeMs,
  isSelectionScopedErrorMessage,
  mapShortcutAction,
  normalizeCustomLanguageTag,
  reduceUiState,
  resolveDisplayedVoiceOverride,
  type SidePanelUiState,
  type UiAction,
} from './ui-state.js';

if (typeof chrome !== 'undefined' && chrome.runtime?.getURL) {
  pdfjsLib.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL(
    'vendor/pdfjs/pdf.worker.min.mjs',
  );
}

function getEl<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) {
    throw new Error(`Missing required Side Panel element #${id}`);
  }
  return el as T;
}

async function sendBackgroundCommand(
  msg: Extract<RuntimeMessage, { target: 'background' }>,
): Promise<BackgroundResponse | null> {
  if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) {
    return null;
  }
  try {
    return (await chrome.runtime.sendMessage(msg)) as BackgroundResponse;
  } catch {
    return null;
  }
}

function generateLocalDocId(): string {
  if (
    typeof globalThis.crypto !== 'undefined' &&
    typeof globalThis.crypto.randomUUID === 'function'
  ) {
    return `doc_${globalThis.crypto.randomUUID()}`;
  }
  return `doc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function escapeCssAttr(value: string): string {
  if (
    typeof globalThis.CSS !== 'undefined' &&
    typeof globalThis.CSS.escape === 'function'
  ) {
    return globalThis.CSS.escape(value);
  }
  return value.replace(/[^a-zA-Z0-9_-]/g, '\\$&');
}

export function createSidePanelController() {
  const settingsStore =
    typeof chrome !== 'undefined' && chrome.storage?.local
      ? createSettingsStore(chrome.storage.local)
      : null;

  const mediaDarkQuery =
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: dark)')
      : null;

  let state: SidePanelUiState = createInitialUiState({
    systemPrefersDark: mediaDarkQuery?.matches ?? false,
  });

  // DOM References
  const btnReadPage = getEl<HTMLButtonElement>('btn-read-page');
  const btnReadSelection = getEl<HTMLButtonElement>('btn-read-selection');
  const btnTogglePaste = getEl<HTMLButtonElement>('btn-toggle-paste');
  const btnToggleOutline = getEl<HTMLButtonElement>('btn-toggle-outline');
  const btnToggleSettings = getEl<HTMLButtonElement>('btn-toggle-settings');
  const btnToggleTheme = getEl<HTMLButtonElement>('btn-toggle-theme');

  const badgeSource = getEl<HTMLSpanElement>('badge-source');
  const badgeLangs = getEl<HTMLSpanElement>('badge-langs');
  const extractingBanner = getEl<HTMLDivElement>('extracting-banner');
  const extractionNoticeBanner = getEl<HTMLDivElement>('extraction-notice-banner');
  const extractionNoticeText = getEl<HTMLSpanElement>('extraction-notice-text');
  const btnDismissNotice = getEl<HTMLButtonElement>('btn-dismiss-notice');
  const playbackErrorBanner = getEl<HTMLDivElement>('playback-error-banner');
  const playbackErrorText = getEl<HTMLSpanElement>('playback-error-text');

  const pastePanel = getEl<HTMLElement>('paste-panel');
  const btnClosePaste = getEl<HTMLButtonElement>('btn-close-paste');
  const dropZone = getEl<HTMLDivElement>('drop-zone');
  const fileInput = getEl<HTMLInputElement>('file-input');
  const pasteTitleInput = getEl<HTMLInputElement>('paste-title-input');
  const pasteTextarea = getEl<HTMLTextAreaElement>('paste-textarea');
  const btnReadPasted = getEl<HTMLButtonElement>('btn-read-pasted');

  const errorCard = getEl<HTMLElement>('error-card');
  const errorTitle = getEl<HTMLHeadingElement>('error-title');
  const errorBody = getEl<HTMLParagraphElement>('error-body');
  const errorUrl = getEl<HTMLParagraphElement>('error-url');
  const errorActions = getEl<HTMLDivElement>('error-actions');

  const outlineDrawer = getEl<HTMLElement>('outline-drawer');
  const btnCloseOutline = getEl<HTMLButtonElement>('btn-close-outline');
  const outlineList = getEl<HTMLElement>('outline-list');

  const settingsDrawer = getEl<HTMLElement>('settings-drawer');
  const btnCloseSettings = getEl<HTMLButtonElement>('btn-close-settings');
  const btnRefreshVoices = getEl<HTMLButtonElement>('btn-refresh-voices');
  const voiceLangSelect = getEl<HTMLSelectElement>('voice-lang-select');
  const voiceOverrideSelect = getEl<HTMLSelectElement>('voice-override-select');
  const voiceCustomLangInput = getEl<HTMLInputElement>('voice-custom-lang-input');
  const btnAddLangTag = getEl<HTMLButtonElement>('btn-add-lang-tag');
  const btnClearLangOverride = getEl<HTMLButtonElement>('btn-clear-lang-override');
  const voiceOverridesList = getEl<HTMLUListElement>('voice-overrides-list');
  const settingTheme = getEl<HTMLSelectElement>('setting-theme');
  const settingPerParagraphLang = getEl<HTMLInputElement>(
    'setting-per-paragraph-lang',
  );
  const settingAutoScroll = getEl<HTMLInputElement>('setting-auto-scroll');
  const settingPageHighlight = getEl<HTMLInputElement>('setting-page-highlight');

  const readerViewport = getEl<HTMLElement>('reader-viewport');
  const emptyState = getEl<HTMLDivElement>('empty-state');
  const btnEmptyRead = getEl<HTMLButtonElement>('btn-empty-read');
  const btnEmptyPaste = getEl<HTMLButtonElement>('btn-empty-paste');
  const documentContainer = getEl<HTMLElement>('document-container');
  const docTitle = getEl<HTMLHeadingElement>('doc-title');
  const docByline = getEl<HTMLParagraphElement>('doc-byline');
  const readerBlocks = getEl<HTMLDivElement>('reader-blocks');
  const btnFollowReading = getEl<HTMLButtonElement>('btn-follow-reading');

  const progressBarTrack = getEl<HTMLDivElement>('progress-bar-track');
  const progressBarFill = getEl<HTMLDivElement>('progress-bar-fill');
  const chunkCounter = getEl<HTMLSpanElement>('chunk-counter');
  const timeElapsed = getEl<HTMLSpanElement>('time-elapsed');
  const timeRemaining = getEl<HTMLSpanElement>('time-remaining');

  const btnPrevPara = getEl<HTMLButtonElement>('btn-prev-para');
  const btnPrevSent = getEl<HTMLButtonElement>('btn-prev-sent');
  const btnPlayPause = getEl<HTMLButtonElement>('btn-play-pause');
  const btnStop = getEl<HTMLButtonElement>('btn-stop');
  const btnNextSent = getEl<HTMLButtonElement>('btn-next-sent');
  const btnNextPara = getEl<HTMLButtonElement>('btn-next-para');

  const btnSpeedDown = getEl<HTMLButtonElement>('btn-speed-down');
  const speedSlider = getEl<HTMLInputElement>('speed-slider');
  const btnSpeedUp = getEl<HTMLButtonElement>('btn-speed-up');
  const speedLabel = getEl<HTMLSpanElement>('speed-label');
  const speedPresets = document.getElementById('speed-presets');

  // Tracking DOM caches for smooth incremental updates
  let renderedDocId: string | null = null;
  let lastAutoScrolledChunkKey = '';
  let isProgrammaticScroll = false;
  let programmaticScrollTimer: ReturnType<typeof setTimeout> | null = null;
  let selectedOverrideLang = 'en-US';
  let customLanguageTags: string[] = [];
  let lastRenderedVoiceOptionsKey = '';
  let lastExtractionMode: 'auto' | 'article' | 'selection' = 'auto';
  let inFlightLocalExtraction = 0;

  function dispatch(action: UiAction): void {
    state = reduceUiState(state, action);
    render();
  }

  function applyTheme(): void {
    document.documentElement.dataset.theme = state.effectiveTheme;
    btnToggleTheme.textContent =
      state.effectiveTheme === 'dark' ? 'Light' : 'Dark';
  }

  function scrollActiveChunkIntoView(behavior: ScrollBehavior = 'smooth'): void {
    const activeChunk = readerBlocks.querySelector<HTMLElement>(
      '.cr-chunk.is-active',
    );
    const activeBlock =
      activeChunk ??
      readerBlocks.querySelector<HTMLElement>('[data-active-block="true"]');
    if (!activeBlock) {
      return;
    }

    isProgrammaticScroll = true;
    if (programmaticScrollTimer !== null) {
      clearTimeout(programmaticScrollTimer);
    }
    if (typeof activeBlock.scrollIntoView === 'function') {
      activeBlock.scrollIntoView({ block: 'nearest', behavior });
    }
    programmaticScrollTimer = setTimeout(() => {
      isProgrammaticScroll = false;
      programmaticScrollTimer = null;
    }, 450);
  }

  function renderHeaderAndDrawers(): void {
    btnTogglePaste.setAttribute('aria-expanded', String(state.pastePanelOpen));
    btnToggleOutline.setAttribute('aria-expanded', String(state.outlineOpen));
    btnToggleSettings.setAttribute('aria-expanded', String(state.settingsOpen));

    pastePanel.hidden = !state.pastePanelOpen;
    outlineDrawer.hidden = !state.outlineOpen;
    settingsDrawer.hidden = !state.settingsOpen;
  }

  function renderStatusStrip(): void {
    const doc = state.document;
    const pb = state.playback;

    if (doc) {
      badgeSource.hidden = false;
      badgeSource.textContent = formatSourceLabel(doc.sourceType);

      badgeLangs.hidden = false;
      const langs =
        doc.detectedLanguages.length > 0
          ? doc.detectedLanguages
          : [doc.primaryLanguage.language];
      badgeLangs.textContent = langs.join(' + ');
    } else {
      badgeSource.hidden = true;
      badgeLangs.hidden = true;
    }

    extractingBanner.hidden = !state.isExtracting;

    if (state.extractionNotice) {
      extractionNoticeBanner.hidden = false;
      extractionNoticeText.textContent = state.extractionNotice.message;
    } else {
      extractionNoticeBanner.hidden = true;
      extractionNoticeText.textContent = '';
    }

    if (pb.status === 'error' && pb.errorMessage) {
      playbackErrorBanner.hidden = false;
      playbackErrorText.textContent = pb.errorMessage;
    } else {
      playbackErrorBanner.hidden = true;
      playbackErrorText.textContent = '';
    }
  }

  function renderErrorCard(): void {
    const err = state.extractionError;
    if (!err) {
      errorCard.hidden = true;
      return;
    }

    const card = formatErrorCard(err.code, err.message, err.url, {
      mode: lastExtractionMode,
    });
    errorCard.hidden = false;
    errorTitle.textContent = card.title;
    errorBody.textContent = card.body;

    if (card.url) {
      errorUrl.hidden = false;
      errorUrl.textContent = card.url;
    } else {
      errorUrl.hidden = true;
      errorUrl.textContent = '';
    }

    errorActions.textContent = '';
    for (const action of card.actions) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = action.primary ? 'cr-btn cr-btn-primary' : 'cr-btn';
      btn.textContent = action.label;
      btn.addEventListener('click', () => {
        if (action.id === 'paste') {
          lastExtractionMode = 'auto';
          dispatch({ type: 'OPEN_PASTE_FROM_ERROR' });
          pasteTextarea.focus();
        } else if (action.id === 'retry-selection') {
          void extractFromActiveTab('selection');
        } else if (action.id === 'retry-auto') {
          const retryMode =
            lastExtractionMode === 'selection' ||
            isSelectionScopedErrorMessage(err.message)
              ? 'selection'
              : 'auto';
          void extractFromActiveTab(retryMode);
        } else if (action.id === 'retry-article') {
          void extractFromActiveTab('article');
        } else {
          dispatch({ type: 'CLEAR_ERROR' });
        }
      });
      errorActions.appendChild(btn);
    }
  }

  function renderDocumentBlocks(doc: DocumentModel): void {
    docTitle.textContent = doc.title;
    if (doc.byline) {
      docByline.hidden = false;
      docByline.textContent = doc.byline;
    } else {
      docByline.hidden = true;
      docByline.textContent = '';
    }

    const chunksByBlock = new Map<string, SpeechChunk[]>();
    for (const chunk of doc.chunks) {
      const list = chunksByBlock.get(chunk.blockId);
      if (list) {
        list.push(chunk);
      } else {
        chunksByBlock.set(chunk.blockId, [chunk]);
      }
    }

    readerBlocks.textContent = '';
    let activeUl: HTMLUListElement | null = null;

    for (const block of doc.blocks) {
      const tagName = block.kind;
      const el = document.createElement(tagName);
      el.className = `cr-block cr-block-${block.kind}`;
      el.dataset.blockId = block.id;
      el.tabIndex = 0;

      const blockChunks = chunksByBlock.get(block.id);
      if (blockChunks && blockChunks.length > 0) {
        blockChunks.forEach((chunk, idx) => {
          if (idx > 0) {
            el.appendChild(document.createTextNode(' '));
          }
          const span = document.createElement('span');
          span.className = 'cr-chunk';
          span.dataset.chunkIndex = String(chunk.index);
          span.textContent = chunk.text;
          el.appendChild(span);
        });
      } else {
        el.textContent = block.text;
      }

      if (block.kind === 'li') {
        if (!activeUl) {
          activeUl = document.createElement('ul');
          activeUl.className = 'cr-block-list';
          readerBlocks.appendChild(activeUl);
        }
        activeUl.appendChild(el);
      } else {
        activeUl = null;
        readerBlocks.appendChild(el);
      }
    }
  }

  function renderOutlineItems(doc: DocumentModel): void {
    outlineList.textContent = '';
    const items = buildOutlineViewItems(doc, state.playback.currentChunkIndex);
    if (items.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'cr-empty-desc';
      empty.textContent = 'No headings detected in this document.';
      outlineList.appendChild(empty);
      return;
    }

    for (const item of items) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = item.isActive
        ? 'cr-outline-item is-active'
        : 'cr-outline-item';
      btn.dataset.blockId = item.blockId;
      btn.dataset.level = String(item.level);
      btn.textContent = item.title;
      outlineList.appendChild(btn);
    }
  }

  function syncActiveHighlights(doc: DocumentModel, pb: PlaybackState): void {
    const activeChunkIdx =
      doc.chunks.length > 0
        ? Math.max(0, Math.min(doc.chunks.length - 1, pb.currentChunkIndex))
        : -1;
    const activeBlockId =
      activeChunkIdx >= 0
        ? doc.chunks[activeChunkIdx]?.blockId ?? pb.currentBlockId
        : pb.currentBlockId;

    for (const prevBlock of Array.from(
      readerBlocks.querySelectorAll<HTMLElement>('[data-active-block="true"]'),
    )) {
      if (prevBlock.dataset.blockId !== activeBlockId) {
        delete prevBlock.dataset.activeBlock;
      }
    }
    if (activeBlockId) {
      const nextBlock = readerBlocks.querySelector<HTMLElement>(
        `[data-block-id="${escapeCssAttr(activeBlockId)}"]`,
      );
      if (nextBlock) {
        nextBlock.dataset.activeBlock = 'true';
      }
    }

    for (const prevChunk of Array.from(
      readerBlocks.querySelectorAll<HTMLElement>('.cr-chunk.is-active'),
    )) {
      if (prevChunk.dataset.chunkIndex !== String(activeChunkIdx)) {
        prevChunk.classList.remove('is-active');
      }
    }
    if (activeChunkIdx >= 0) {
      const nextChunk = readerBlocks.querySelector<HTMLElement>(
        `.cr-chunk[data-chunk-index="${activeChunkIdx}"]`,
      );
      if (nextChunk) {
        nextChunk.classList.add('is-active');
      }
    }

    const activeItems = buildOutlineViewItems(doc, activeChunkIdx);
    const activeOutlineId =
      activeItems.find((item) => item.isActive)?.blockId ?? null;
    for (const btn of Array.from(
      outlineList.querySelectorAll<HTMLElement>('.cr-outline-item'),
    )) {
      btn.classList.toggle(
        'is-active',
        Boolean(activeOutlineId && btn.dataset.blockId === activeOutlineId),
      );
    }

    const chunkKey = `${doc.docId}:${activeChunkIdx}`;
    const shouldScroll =
      state.settings.autoScroll &&
      !state.userScrolledAway &&
      chunkKey !== lastAutoScrolledChunkKey &&
      (pb.status === 'playing' ||
        pb.status === 'loading' ||
        pb.status === 'paused' ||
        pb.status === 'idle');

    if (shouldScroll && activeChunkIdx >= 0) {
      lastAutoScrolledChunkKey = chunkKey;
      scrollActiveChunkIntoView('smooth');
    }
  }

  function renderReader(): void {
    const doc = state.document;
    if (!doc || doc.chunks.length === 0) {
      emptyState.hidden = false;
      documentContainer.hidden = true;
      btnFollowReading.hidden = true;
      if (renderedDocId !== null) {
        readerBlocks.textContent = '';
        outlineList.textContent = '';
        renderedDocId = null;
        lastAutoScrolledChunkKey = '';
      }
      return;
    }

    emptyState.hidden = true;
    documentContainer.hidden = false;

    if (renderedDocId !== doc.docId) {
      renderedDocId = doc.docId;
      lastAutoScrolledChunkKey = '';
      renderDocumentBlocks(doc);
      renderOutlineItems(doc);
    }

    syncActiveHighlights(doc, state.playback);
    btnFollowReading.hidden = !state.userScrolledAway;
  }

  function renderFooter(): void {
    const pb = state.playback;
    const hasDoc = Boolean(state.document && state.document.chunks.length > 0);
    const total = pb.totalChunks || state.document?.chunks.length || 0;
    const currentDisplay = total > 0 ? Math.min(total, pb.currentChunkIndex + 1) : 0;
    const pct = Math.max(0, Math.min(100, pb.progressPercent || 0));

    progressBarFill.style.width = `${pct}%`;
    progressBarTrack.setAttribute('aria-valuenow', String(pct));

    chunkCounter.textContent = `Chunk ${currentDisplay} / ${total}`;
    timeElapsed.textContent = formatTimeMs(pb.elapsedMs);
    timeRemaining.textContent = formatTimeMs(pb.remainingMs);

    const isPlayingOrLoading =
      pb.status === 'playing' || pb.status === 'loading';
    btnPlayPause.textContent =
      pb.status === 'loading'
        ? '⏳ Loading'
        : isPlayingOrLoading
          ? '⏸ Pause'
          : pb.status === 'paused'
            ? '▶ Resume'
            : '▶ Play';
    btnPlayPause.setAttribute(
      'aria-label',
      isPlayingOrLoading ? 'Pause' : 'Play',
    );

    btnPrevPara.disabled = !hasDoc;
    btnPrevSent.disabled = !hasDoc;
    btnPlayPause.disabled = !hasDoc;
    btnStop.disabled = !hasDoc;
    btnNextSent.disabled = !hasDoc;
    btnNextPara.disabled = !hasDoc;

    const speed = clampSpeed(pb.speed || state.settings.playbackSpeed);
    speedSlider.value = String(speed);
    speedLabel.textContent = `${speed.toFixed(2)}x`;
    if (speedPresets) {
      for (const btn of speedPresets.querySelectorAll<HTMLButtonElement>(
        '.cr-speed-preset',
      )) {
        const preset = Number.parseFloat(btn.dataset.speed ?? '');
        const isActive =
          Number.isFinite(preset) && Math.abs(preset - speed) < 0.001;
        btn.classList.toggle('is-active', isActive);
        btn.setAttribute('aria-pressed', String(isActive));
      }
    }
  }

  function renderVoiceOverrideControls(): void {
    const langList = buildLanguageDropdownList(
      state.document,
      state.settings.voicePreferences,
    );
    for (const custom of customLanguageTags) {
      if (!langList.some((l) => l.toLowerCase() === custom.toLowerCase())) {
        langList.unshift(custom);
      }
    }

    if (
      !langList.some(
        (l) => l.toLowerCase() === selectedOverrideLang.toLowerCase(),
      )
    ) {
      selectedOverrideLang =
        state.document?.primaryLanguage.language ?? langList[0] ?? 'en-US';
    }

    const pool = state.availableVoices;
    const voiceOptionsKey = JSON.stringify({
      langs: langList,
      selectedOverrideLang,
      poolIds: pool.map((v) => `${v.id}:${v.lang}`),
      prefs: state.settings.voicePreferences,
    });
    if (voiceOptionsKey === lastRenderedVoiceOptionsKey) {
      return;
    }
    lastRenderedVoiceOptionsKey = voiceOptionsKey;

    voiceLangSelect.textContent = '';
    for (const lang of langList) {
      const opt = document.createElement('option');
      opt.value = lang;
      opt.textContent = lang;
      voiceLangSelect.appendChild(opt);
    }
    voiceLangSelect.value = selectedOverrideLang;

    const matchingVoices = pool.filter((v) =>
      doesVoiceMatchLanguage(v.lang, selectedOverrideLang),
    );
    const otherVoices = pool.filter((v) => !matchingVoices.includes(v));

    voiceOverrideSelect.textContent = '';
    const autoOpt = document.createElement('option');
    autoOpt.value = '';
    autoOpt.textContent = 'Automatic (best match)';
    voiceOverrideSelect.appendChild(autoOpt);

    const appendVoices = (voices: VoiceInfo[]): void => {
      for (const v of voices) {
        const opt = document.createElement('option');
        opt.value = v.id;
        opt.textContent = `${v.name} (${v.lang})`;
        voiceOverrideSelect.appendChild(opt);
      }
    };

    appendVoices(matchingVoices);
    if (otherVoices.length > 0 && matchingVoices.length === 0) {
      appendVoices(otherVoices);
    }

    const currentPref = resolveDisplayedVoiceOverride(
      state.settings.voicePreferences,
      selectedOverrideLang,
    );
    if (
      currentPref &&
      !Array.from(voiceOverrideSelect.options).some(
        (o) => o.value === currentPref,
      )
    ) {
      const savedOpt = document.createElement('option');
      savedOpt.value = currentPref;
      savedOpt.textContent = `${currentPref} (saved)`;
      voiceOverrideSelect.appendChild(savedOpt);
    }
    voiceOverrideSelect.value = currentPref;

    voiceOverridesList.textContent = '';
    for (const [lang, voiceId] of Object.entries(
      state.settings.voicePreferences,
    )) {
      const li = document.createElement('li');
      li.className = 'cr-override-chip';
      const txt = document.createElement('span');
      txt.textContent = `${lang}: ${voiceId}`;
      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'cr-btn cr-btn-sm';
      removeBtn.textContent = '×';
      removeBtn.setAttribute('aria-label', `Remove voice override for ${lang}`);
      removeBtn.addEventListener('click', () => {
        const nextPrefs = { ...state.settings.voicePreferences };
        delete nextPrefs[lang];
        void updateSettings({ voicePreferences: nextPrefs });
      });
      li.appendChild(txt);
      li.appendChild(removeBtn);
      voiceOverridesList.appendChild(li);
    }
  }

  function renderSettings(): void {
    const s = state.settings;
    settingTheme.value = s.theme;
    settingPerParagraphLang.checked = s.perParagraphLanguageDetection;
    settingAutoScroll.checked = s.autoScroll;
    settingPageHighlight.checked = s.pageHighlight;

    renderVoiceOverrideControls();
  }

  function render(): void {
    applyTheme();
    renderHeaderAndDrawers();
    renderStatusStrip();
    renderErrorCard();
    renderReader();
    renderFooter();
    renderSettings();
  }

  async function updateSettings(
    partial: Partial<ExtensionSettings>,
  ): Promise<void> {
    const merged = normalizeSettings({
      ...state.settings,
      ...partial,
      voicePreferences:
        partial.voicePreferences !== undefined
          ? partial.voicePreferences
          : state.settings.voicePreferences,
    });
    dispatch({ type: 'SETTINGS_UPDATED', settings: merged });

    const res = await sendBackgroundCommand({
      target: 'background',
      type: 'CMD_UPDATE_SETTINGS',
      settings: partial,
    });
    if (res && res.ok && 'settings' in res) {
      dispatch({ type: 'SETTINGS_UPDATED', settings: res.settings });
    } else if (settingsStore) {
      const saved = await settingsStore.update(partial);
      dispatch({ type: 'SETTINGS_UPDATED', settings: saved });
    }
  }

  async function refreshVoices(): Promise<void> {
    const res = await sendBackgroundCommand({
      target: 'background',
      type: 'CMD_LIST_VOICES',
    });
    if (res && res.ok && 'voices' in res) {
      dispatch({ type: 'VOICES_LOADED', voices: res.voices });
    }
  }

  async function resolveCurrentWindowId(): Promise<number | undefined> {
    if (typeof chrome === 'undefined') {
      return undefined;
    }
    try {
      const win = await chrome.windows?.getCurrent?.();
      return typeof win?.id === 'number' ? win.id : undefined;
    } catch {
      return undefined;
    }
  }

  async function extractFromActiveTab(
    mode: 'auto' | 'article' | 'selection',
  ): Promise<void> {
    lastExtractionMode = mode;
    inFlightLocalExtraction += 1;
    try {
      dispatch({
        type: 'EXTRACTION_STATUS_RECEIVED',
        loading: true,
        error: null,
      });
      const windowId = await resolveCurrentWindowId();
      const res = await sendBackgroundCommand({
        target: 'background',
        type: 'CMD_EXTRACT_ACTIVE_TAB',
        mode,
        ...(windowId !== undefined ? { windowId } : {}),
      });
      if (res && res.ok && 'snapshot' in res) {
        applySnapshot(res.snapshot);
      } else if (!res || !res.ok) {
        dispatch({
          type: 'EXTRACTION_STATUS_RECEIVED',
          loading: false,
          error: {
            code: 'UNKNOWN',
            message:
              res && !res.ok
                ? res.error
                : 'Background service worker is unavailable.',
          },
        });
      }
    } finally {
      inFlightLocalExtraction = Math.max(0, inFlightLocalExtraction - 1);
    }
  }

  function applySnapshot(snapshot: BackgroundSnapshot): void {
    dispatch({
      type: 'SNAPSHOT_RECEIVED',
      document: snapshot.document,
      playback: snapshot.playback,
      isExtracting: snapshot.isExtracting,
      extractionError: snapshot.extractionError,
      extractionNotice: snapshot.extractionNotice ?? null,
    });
  }

  async function loadPlainTextIntoReader(
    rawText: string,
    titleInput: string,
    url: string,
    sourceType: 'paste' | 'pdf',
  ): Promise<void> {
    lastExtractionMode = 'auto';
    const parsed = extractFromPlainText(rawText, titleInput || undefined);
    if (parsed.blocks.length === 0) {
      dispatch({
        type: 'EXTRACTION_STATUS_RECEIVED',
        loading: false,
        error: {
          code: 'EMPTY_CONTENT',
          message: 'No readable text was found in the pasted content.',
        },
      });
      return;
    }

    dispatch({
      type: 'EXTRACTION_STATUS_RECEIVED',
      loading: true,
      error: null,
    });

    const { primaryLanguage, blockLanguages } =
      await detectDocumentAndBlockLanguages(parsed.blocks, undefined, {
        perParagraph: state.settings.perParagraphLanguageDetection,
      });

    const doc = buildDocumentModel({
      docId: generateLocalDocId(),
      title: parsed.title,
      url,
      sourceType,
      blocks: parsed.blocks,
      primaryLanguage,
      blockLanguages,
    });

    const res = await sendBackgroundCommand({
      target: 'background',
      type: 'CMD_LOAD_DOCUMENT',
      document: doc,
      autoPlay: true,
    });

    dispatch({ type: 'TOGGLE_PASTE_PANEL', open: false });
    if (res && res.ok && 'snapshot' in res) {
      applySnapshot(res.snapshot);
    }
  }

  async function handleDroppedOrSelectedFile(file: File): Promise<void> {
    lastExtractionMode = 'auto';
    const lowerName = file.name.toLowerCase();
    const isPdf =
      lowerName.endsWith('.pdf') || file.type === 'application/pdf';

    dispatch({
      type: 'EXTRACTION_STATUS_RECEIVED',
      loading: true,
      error: null,
    });

    try {
      if (isPdf) {
        const buffer = await file.arrayBuffer();
        const bytes = new Uint8Array(buffer);
        const extracted = await extractPdfFromBytes(
          bytes,
          file.name,
          `local-file://${file.name}`,
          { getDocument: pdfjsLib.getDocument },
        );

        if (extracted.kind === 'error') {
          dispatch({
            type: 'EXTRACTION_STATUS_RECEIVED',
            loading: false,
            error: {
              code: extracted.errorCode,
              message: extracted.message,
              url: extracted.url,
            },
          });
          return;
        }

        if (extracted.kind === 'blocks') {
          const { primaryLanguage, blockLanguages } =
            await detectDocumentAndBlockLanguages(
              extracted.blocks,
              extracted.htmlLang,
              {
                perParagraph: state.settings.perParagraphLanguageDetection,
              },
            );

          const doc = buildDocumentModel({
            docId: generateLocalDocId(),
            title: extracted.title,
            url: extracted.url,
            sourceType: 'pdf',
            blocks: extracted.blocks,
            primaryLanguage,
            blockLanguages,
          });

          const res = await sendBackgroundCommand({
            target: 'background',
            type: 'CMD_LOAD_DOCUMENT',
            document: doc,
            autoPlay: true,
          });

          dispatch({ type: 'TOGGLE_PASTE_PANEL', open: false });
          if (res && res.ok && 'snapshot' in res) {
            applySnapshot(res.snapshot);
          }
        }
        return;
      }

      const textContent = await file.text();
      await loadPlainTextIntoReader(
        textContent,
        file.name.replace(/\.(?:txt|md)$/i, ''),
        `local-file://${file.name}`,
        'paste',
      );
    } catch (err) {
      dispatch({
        type: 'EXTRACTION_STATUS_RECEIVED',
        loading: false,
        error: {
          code: 'PDF_FETCH_FAILED',
          message:
            err instanceof Error
              ? `Failed to read file: ${err.message}`
              : 'Failed to read dropped file.',
        },
      });
    }
  }

  async function togglePlayPause(): Promise<void> {
    if (!state.document || state.document.chunks.length === 0) {
      return;
    }
    const status = state.playback.status;
    if (status === 'playing' || status === 'loading') {
      await sendBackgroundCommand({ target: 'background', type: 'CMD_PAUSE' });
    } else if (status === 'paused') {
      await sendBackgroundCommand({ target: 'background', type: 'CMD_RESUME' });
    } else if (status === 'completed') {
      await sendBackgroundCommand({
        target: 'background',
        type: 'CMD_PLAY',
        fromChunkIndex: 0,
      });
    } else {
      await sendBackgroundCommand({ target: 'background', type: 'CMD_PLAY' });
    }
  }

  async function setSpeed(nextSpeed: number): Promise<void> {
    const clamped = clampSpeed(nextSpeed);
    dispatch({
      type: 'PLAYBACK_STATE_RECEIVED',
      playback: { ...state.playback, speed: clamped },
    });
    const res = await sendBackgroundCommand({
      target: 'background',
      type: 'CMD_SET_SPEED',
      speed: clamped,
    });
    if (res && res.ok && 'state' in res) {
      dispatch({ type: 'PLAYBACK_STATE_RECEIVED', playback: res.state });
    }
  }

  function bindEventListeners(): void {
    btnReadPage.addEventListener('click', () => {
      void extractFromActiveTab('article');
    });
    btnEmptyRead.addEventListener('click', () => {
      void extractFromActiveTab('auto');
    });
    btnReadSelection.addEventListener('click', () => {
      void extractFromActiveTab('selection');
    });

    btnTogglePaste.addEventListener('click', () => {
      dispatch({ type: 'TOGGLE_PASTE_PANEL' });
    });
    btnEmptyPaste.addEventListener('click', () => {
      dispatch({ type: 'TOGGLE_PASTE_PANEL', open: true });
      pasteTextarea.focus();
    });
    btnClosePaste.addEventListener('click', () => {
      dispatch({ type: 'TOGGLE_PASTE_PANEL', open: false });
    });

    btnToggleOutline.addEventListener('click', () => {
      dispatch({ type: 'TOGGLE_OUTLINE' });
    });
    btnCloseOutline.addEventListener('click', () => {
      dispatch({ type: 'TOGGLE_OUTLINE', open: false });
    });

    btnToggleSettings.addEventListener('click', () => {
      const opening = !state.settingsOpen;
      dispatch({ type: 'TOGGLE_SETTINGS', open: opening });
      if (opening) {
        void refreshVoices();
      }
    });
    btnCloseSettings.addEventListener('click', () => {
      dispatch({ type: 'TOGGLE_SETTINGS', open: false });
    });

    btnToggleTheme.addEventListener('click', () => {
      const nextTheme: ThemeMode =
        state.effectiveTheme === 'dark' ? 'light' : 'dark';
      void updateSettings({ theme: nextTheme });
    });
    btnDismissNotice.addEventListener('click', () => {
      dispatch({ type: 'CLEAR_NOTICE' });
    });

    // Dropzone & File Input
    dropZone.addEventListener('dragover', (e) => {
      e.preventDefault();
      dropZone.classList.add('is-dragover');
    });
    dropZone.addEventListener('dragleave', () => {
      dropZone.classList.remove('is-dragover');
    });
    dropZone.addEventListener('drop', (e) => {
      e.preventDefault();
      dropZone.classList.remove('is-dragover');
      const file = e.dataTransfer?.files?.[0];
      if (file) {
        void handleDroppedOrSelectedFile(file);
      }
    });
    fileInput.addEventListener('change', () => {
      const file = fileInput.files?.[0];
      if (file) {
        void handleDroppedOrSelectedFile(file);
        fileInput.value = '';
      }
    });
    btnReadPasted.addEventListener('click', () => {
      void loadPlainTextIntoReader(
        pasteTextarea.value,
        pasteTitleInput.value.trim(),
        'paste://text',
        'paste',
      );
    });

    // Outline click-to-jump
    outlineList.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement | null)?.closest<HTMLElement>(
        '[data-block-id]',
      );
      const blockId = btn?.dataset.blockId;
      if (!blockId) {
        return;
      }
      dispatch({ type: 'SET_USER_SCROLLED_AWAY', value: false });
      void sendBackgroundCommand({
        target: 'background',
        type: 'CMD_JUMP_TO_BLOCK',
        blockId,
        autoPlay: true,
      });
    });

    // Reader click-any-paragraph to jump
    readerBlocks.addEventListener('click', (e) => {
      const blockEl = (e.target as HTMLElement | null)?.closest<HTMLElement>(
        '[data-block-id]',
      );
      const blockId = blockEl?.dataset.blockId;
      if (!blockId) {
        return;
      }
      dispatch({ type: 'SET_USER_SCROLLED_AWAY', value: false });
      void sendBackgroundCommand({
        target: 'background',
        type: 'CMD_JUMP_TO_BLOCK',
        blockId,
        autoPlay: true,
      });
    });
    readerBlocks.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') {
        return;
      }
      const blockEl = (e.target as HTMLElement | null)?.closest<HTMLElement>(
        '[data-block-id]',
      );
      const blockId = blockEl?.dataset.blockId;
      if (!blockId) {
        return;
      }
      e.preventDefault();
      dispatch({ type: 'SET_USER_SCROLLED_AWAY', value: false });
      void sendBackgroundCommand({
        target: 'background',
        type: 'CMD_JUMP_TO_BLOCK',
        blockId,
        autoPlay: true,
      });
    });

    // Smart Auto-Scroll away detection
    const markUserScrollIfActive = () => {
      if (isProgrammaticScroll || !state.settings.autoScroll) {
        return;
      }
      if (
        state.playback.status === 'playing' ||
        state.playback.status === 'loading'
      ) {
        if (!state.userScrolledAway) {
          dispatch({ type: 'SET_USER_SCROLLED_AWAY', value: true });
        }
      }
    };
    readerViewport.addEventListener('wheel', markUserScrollIfActive, {
      passive: true,
    });
    readerViewport.addEventListener('touchmove', markUserScrollIfActive, {
      passive: true,
    });
    readerViewport.addEventListener(
      'scroll',
      () => {
        if (isProgrammaticScroll || !state.settings.autoScroll) {
          return;
        }
        if (
          state.playback.status !== 'playing' &&
          state.playback.status !== 'loading'
        ) {
          return;
        }
        const activeEl =
          readerBlocks.querySelector<HTMLElement>('.cr-chunk.is-active') ??
          readerBlocks.querySelector<HTMLElement>('[data-active-block="true"]');
        if (!activeEl) {
          return;
        }
        const vpRect = readerViewport.getBoundingClientRect();
        const elRect = activeEl.getBoundingClientRect();
        const isOutOfView =
          elRect.bottom < vpRect.top + 8 || elRect.top > vpRect.bottom - 8;
        if (isOutOfView && !state.userScrolledAway) {
          dispatch({ type: 'SET_USER_SCROLLED_AWAY', value: true });
        }
      },
      { passive: true },
    );

    btnFollowReading.addEventListener('click', () => {
      dispatch({ type: 'SET_USER_SCROLLED_AWAY', value: false });
      scrollActiveChunkIntoView('smooth');
    });

    // Transport Controls
    btnPlayPause.addEventListener('click', () => {
      void togglePlayPause();
    });
    btnStop.addEventListener('click', () => {
      void sendBackgroundCommand({ target: 'background', type: 'CMD_STOP' });
    });
    btnPrevSent.addEventListener('click', () => {
      void sendBackgroundCommand({
        target: 'background',
        type: 'CMD_PREV_SENTENCE',
      });
    });
    btnNextSent.addEventListener('click', () => {
      void sendBackgroundCommand({
        target: 'background',
        type: 'CMD_NEXT_SENTENCE',
      });
    });
    btnPrevPara.addEventListener('click', () => {
      void sendBackgroundCommand({
        target: 'background',
        type: 'CMD_PREV_PARAGRAPH',
      });
    });
    btnNextPara.addEventListener('click', () => {
      void sendBackgroundCommand({
        target: 'background',
        type: 'CMD_NEXT_PARAGRAPH',
      });
    });

    // Speed Controls
    speedSlider.addEventListener('input', () => {
      const val = Number.parseFloat(speedSlider.value);
      void setSpeed(val);
    });
    btnSpeedDown.addEventListener('click', () => {
      const current = state.playback.speed || state.settings.playbackSpeed;
      void setSpeed(current - SPEED_STEP);
    });
    btnSpeedUp.addEventListener('click', () => {
      const current = state.playback.speed || state.settings.playbackSpeed;
      void setSpeed(current + SPEED_STEP);
    });
    speedPresets?.addEventListener('click', (e) => {
      const target = e.target as HTMLElement | null;
      const btn = target?.closest<HTMLButtonElement>('.cr-speed-preset');
      if (!btn) {
        return;
      }
      const val = Number.parseFloat(btn.dataset.speed ?? '');
      if (Number.isFinite(val)) {
        void setSpeed(val);
      }
    });

    // Settings Controls
    btnRefreshVoices.addEventListener('click', () => {
      void refreshVoices();
    });

    voiceLangSelect.addEventListener('change', () => {
      selectedOverrideLang = voiceLangSelect.value;
      renderVoiceOverrideControls();
    });

    voiceOverrideSelect.addEventListener('change', () => {
      const val = voiceOverrideSelect.value.trim();
      const nextPrefs = val
        ? {
            ...state.settings.voicePreferences,
            [selectedOverrideLang]: val,
          }
        : clearVoiceOverrideForLanguage(
            state.settings.voicePreferences,
            selectedOverrideLang,
            'automatic',
          );
      void updateSettings({ voicePreferences: nextPrefs });
    });

    btnAddLangTag.addEventListener('click', () => {
      const tag = normalizeCustomLanguageTag(voiceCustomLangInput.value);
      if (!tag) {
        return;
      }
      if (!customLanguageTags.includes(tag)) {
        customLanguageTags = [tag, ...customLanguageTags];
      }
      selectedOverrideLang = tag;
      voiceCustomLangInput.value = '';
      renderVoiceOverrideControls();
    });

    btnClearLangOverride.addEventListener('click', () => {
      const nextPrefs = clearVoiceOverrideForLanguage(
        state.settings.voicePreferences,
        selectedOverrideLang,
        'reset',
      );
      void updateSettings({ voicePreferences: nextPrefs });
    });

    settingTheme.addEventListener('change', () => {
      void updateSettings({ theme: settingTheme.value as ThemeMode });
    });
    settingPerParagraphLang.addEventListener('change', () => {
      void updateSettings({
        perParagraphLanguageDetection: settingPerParagraphLang.checked,
      });
    });
    settingAutoScroll.addEventListener('change', () => {
      void updateSettings({
        autoScroll: settingAutoScroll.checked,
      });
    });
    settingPageHighlight.addEventListener('change', () => {
      void updateSettings({
        pageHighlight: settingPageHighlight.checked,
      });
    });

    // Keyboard Shortcuts
    document.addEventListener('keydown', (e) => {
      const action = mapShortcutAction(e);
      if (!action) {
        return;
      }

      switch (action) {
        case 'toggle-play-pause':
          e.preventDefault();
          void togglePlayPause();
          break;
        case 'prev-sentence':
          e.preventDefault();
          void sendBackgroundCommand({
            target: 'background',
            type: 'CMD_PREV_SENTENCE',
          });
          break;
        case 'next-sentence':
          e.preventDefault();
          void sendBackgroundCommand({
            target: 'background',
            type: 'CMD_NEXT_SENTENCE',
          });
          break;
        case 'prev-paragraph':
          e.preventDefault();
          void sendBackgroundCommand({
            target: 'background',
            type: 'CMD_PREV_PARAGRAPH',
          });
          break;
        case 'next-paragraph':
          e.preventDefault();
          void sendBackgroundCommand({
            target: 'background',
            type: 'CMD_NEXT_PARAGRAPH',
          });
          break;
        case 'speed-up':
          e.preventDefault();
          void setSpeed(
            (state.playback.speed || state.settings.playbackSpeed) + SPEED_STEP,
          );
          break;
        case 'speed-down':
          e.preventDefault();
          void setSpeed(
            (state.playback.speed || state.settings.playbackSpeed) - SPEED_STEP,
          );
          break;
        case 'toggle-outline':
          e.preventDefault();
          dispatch({ type: 'TOGGLE_OUTLINE' });
          break;
        case 'toggle-theme':
          e.preventDefault();
          void updateSettings({
            theme: state.effectiveTheme === 'dark' ? 'light' : 'dark',
          });
          break;
        case 'escape':
          e.preventDefault();
          if (state.outlineOpen || state.settingsOpen || state.pastePanelOpen) {
            dispatch({ type: 'TOGGLE_OUTLINE', open: false });
            dispatch({ type: 'TOGGLE_SETTINGS', open: false });
            dispatch({ type: 'TOGGLE_PASTE_PANEL', open: false });
          } else {
            void sendBackgroundCommand({
              target: 'background',
              type: 'CMD_STOP',
            });
          }
          break;
      }
    });

    // System color scheme listener
    if (mediaDarkQuery && typeof mediaDarkQuery.addEventListener === 'function') {
      mediaDarkQuery.addEventListener('change', (ev) => {
        dispatch({
          type: 'SYSTEM_THEME_CHANGED',
          systemPrefersDark: ev.matches,
        });
      });
    }

    // chrome.storage.local live sync
    if (typeof chrome !== 'undefined' && chrome.storage?.onChanged) {
      chrome.storage.onChanged.addListener((changes, areaName) => {
        if (areaName !== 'local') {
          return;
        }
        const change = changes[SETTINGS_STORAGE_KEY];
        if (change) {
          dispatch({
            type: 'SETTINGS_UPDATED',
            settings: normalizeSettings(change.newValue),
          });
        }
      });
    }

    // Runtime broadcast listener
    if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage) {
      chrome.runtime.onMessage.addListener((message: unknown) => {
        if (!message || typeof message !== 'object') {
          return false;
        }
        const msg = message as RuntimeMessage;
        if (msg.target !== 'broadcast') {
          return false;
        }
        if (msg.type === 'EVT_SNAPSHOT') {
          if (inFlightLocalExtraction === 0) {
            lastExtractionMode = 'auto';
          }
          applySnapshot({
            document: msg.document,
            playback: msg.playback,
            isExtracting: msg.isExtracting,
            extractionError: msg.extractionError,
            extractionNotice: msg.extractionNotice ?? null,
          });
        } else if (msg.type === 'EVT_PLAYBACK_STATE') {
          dispatch({
            type: 'PLAYBACK_STATE_RECEIVED',
            playback: msg.playback,
          });
        } else if (msg.type === 'EVT_EXTRACTION_STATUS') {
          if (inFlightLocalExtraction === 0) {
            lastExtractionMode = 'auto';
          }
          dispatch({
            type: 'EXTRACTION_STATUS_RECEIVED',
            loading: msg.loading,
            error: msg.error,
          });
        }
        return false;
      });
    }
  }

  async function init(): Promise<void> {
    const appVersionEl = document.getElementById('app-version');
    const manifestVersion =
      typeof chrome !== 'undefined'
        ? chrome.runtime?.getManifest?.()?.version
        : undefined;
    if (
      appVersionEl &&
      typeof manifestVersion === 'string' &&
      manifestVersion.trim()
    ) {
      appVersionEl.textContent = `v${manifestVersion.trim()}`;
    }

    bindEventListeners();
    render();

    if (settingsStore) {
      const saved = await settingsStore.get();
      dispatch({ type: 'SETTINGS_UPDATED', settings: saved });
    }

    const res = await sendBackgroundCommand({
      target: 'background',
      type: 'CMD_GET_SNAPSHOT',
    });
    if (res && res.ok && 'snapshot' in res) {
      applySnapshot(res.snapshot);
    }

    void refreshVoices();
  }

  return { init };
}

if (typeof document !== 'undefined' && document.getElementById('app')) {
  const controller = createSidePanelController();
  void controller.init();
}
