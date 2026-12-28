import { normalizeBcp47 } from '../language/language-detector.js';
import { SPEED_STEP, clampSpeed } from '../shared/constants.js';
import type {
  DocumentModel,
  ExtensionSettings,
  PlaybackState,
  SpeechChunk,
  ThemeMode,
  VoiceInfo,
} from '../shared/types.js';
import {
  buildLanguageDropdownList,
  buildOutlineViewItems,
  clearVoiceOverrideForLanguage,
  createInitialUiState,
  doesVoiceMatchLanguage,
  formatErrorCard,
  formatSourceLabel,
  formatTimeMs,
  mapShortcutAction,
  normalizeCustomLanguageTag,
  reduceUiState,
  resolveDisplayedVoiceOverride,
  type SidePanelUiState,
  type UiAction,
} from '../sidepanel/ui-state.js';
import {
  createDesktopHost,
  type DesktopHost,
  type DesktopSnapshot,
} from './desktop-host.js';

export interface DesktopAppControllerOptions {
  host?: DesktopHost;
  doc?: Document;
  win?: Window;
}

function getEl<T extends HTMLElement>(doc: Document, id: string): T {
  const el = doc.getElementById(id);
  if (!el) {
    throw new Error(`Missing required desktop UI element #${id}`);
  }
  return el as T;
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

export function createDesktopAppController(
  options: DesktopAppControllerOptions = {},
): {
  host: DesktopHost;
  init: () => Promise<void>;
  dispose: () => void;
  getState: () => SidePanelUiState;
} {
  const doc = options.doc ?? globalThis.document;
  const win = options.win ?? doc.defaultView ?? globalThis.window;
  const host = options.host ?? createDesktopHost();

  const mediaDarkQuery =
    win && typeof win.matchMedia === 'function'
      ? win.matchMedia('(prefers-color-scheme: dark)')
      : null;

  let state: SidePanelUiState = createInitialUiState({
    systemPrefersDark: mediaDarkQuery?.matches ?? false,
  });

  // DOM references
  const btnCaptureBrowser = getEl<HTMLButtonElement>(doc, 'btn-capture-browser');
  const btnReadClipboard = getEl<HTMLButtonElement>(doc, 'btn-read-clipboard');
  const btnOpenFile = getEl<HTMLButtonElement>(doc, 'btn-open-file');
  const btnTogglePaste = getEl<HTMLButtonElement>(doc, 'btn-toggle-paste');
  const btnToggleOutline = getEl<HTMLButtonElement>(doc, 'btn-toggle-outline');
  const btnToggleSettings = getEl<HTMLButtonElement>(doc, 'btn-toggle-settings');
  const btnToggleTheme = getEl<HTMLButtonElement>(doc, 'btn-toggle-theme');

  const urlForm = getEl<HTMLFormElement>(doc, 'url-form');
  const urlInput = getEl<HTMLInputElement>(doc, 'url-input');

  const badgeSource = getEl<HTMLSpanElement>(doc, 'badge-source');
  const badgeLangs = getEl<HTMLSpanElement>(doc, 'badge-langs');
  const docLangOverrideWrap = getEl<HTMLDivElement>(doc, 'doc-lang-override-wrap');
  const docLangSelect = getEl<HTMLSelectElement>(doc, 'doc-lang-select');
  const extractingBanner = getEl<HTMLDivElement>(doc, 'extracting-banner');
  const extractionNoticeBanner = getEl<HTMLDivElement>(doc, 'extraction-notice-banner');
  const extractionNoticeText = getEl<HTMLSpanElement>(doc, 'extraction-notice-text');
  const btnDismissNotice = getEl<HTMLButtonElement>(doc, 'btn-dismiss-notice');
  const playbackErrorBanner = getEl<HTMLDivElement>(doc, 'playback-error-banner');
  const playbackErrorText = getEl<HTMLSpanElement>(doc, 'playback-error-text');

  const pastePanel = getEl<HTMLElement>(doc, 'paste-panel');
  const btnClosePaste = getEl<HTMLButtonElement>(doc, 'btn-close-paste');
  const dropZone = getEl<HTMLDivElement>(doc, 'drop-zone');
  const fileInput = getEl<HTMLInputElement>(doc, 'file-input');
  const pasteTitleInput = getEl<HTMLInputElement>(doc, 'paste-title-input');
  const pasteTextarea = getEl<HTMLTextAreaElement>(doc, 'paste-textarea');
  const btnReadPasted = getEl<HTMLButtonElement>(doc, 'btn-read-pasted');

  const errorCard = getEl<HTMLElement>(doc, 'error-card');
  const errorTitle = getEl<HTMLHeadingElement>(doc, 'error-title');
  const errorBody = getEl<HTMLParagraphElement>(doc, 'error-body');
  const errorUrl = getEl<HTMLParagraphElement>(doc, 'error-url');
  const errorActions = getEl<HTMLDivElement>(doc, 'error-actions');

  const outlineDrawer = getEl<HTMLElement>(doc, 'outline-drawer');
  const btnCloseOutline = getEl<HTMLButtonElement>(doc, 'btn-close-outline');
  const outlineList = getEl<HTMLElement>(doc, 'outline-list');

  const settingsDrawer = getEl<HTMLElement>(doc, 'settings-drawer');
  const btnCloseSettings = getEl<HTMLButtonElement>(doc, 'btn-close-settings');
  const btnTestVoice = getEl<HTMLButtonElement>(doc, 'btn-test-voice');
  const btnRefreshVoices = getEl<HTMLButtonElement>(doc, 'btn-refresh-voices');
  const voiceLangSelect = getEl<HTMLSelectElement>(doc, 'voice-lang-select');
  const voiceOverrideSelect = getEl<HTMLSelectElement>(doc, 'voice-override-select');
  const voiceCustomLangInput = getEl<HTMLInputElement>(doc, 'voice-custom-lang-input');
  const btnAddLangTag = getEl<HTMLButtonElement>(doc, 'btn-add-lang-tag');
  const btnClearLangOverride = getEl<HTMLButtonElement>(doc, 'btn-clear-lang-override');
  const voiceOverridesList = getEl<HTMLUListElement>(doc, 'voice-overrides-list');
  const settingTheme = getEl<HTMLSelectElement>(doc, 'setting-theme');
  const settingPerParagraphLang = getEl<HTMLInputElement>(doc, 'setting-per-paragraph-lang');
  const settingAutoScroll = getEl<HTMLInputElement>(doc, 'setting-auto-scroll');

  const readerViewport = getEl<HTMLElement>(doc, 'reader-viewport');
  const emptyState = getEl<HTMLDivElement>(doc, 'empty-state');
  const btnEmptyCapture = getEl<HTMLButtonElement>(doc, 'btn-empty-capture');
  const btnEmptyClipboard = getEl<HTMLButtonElement>(doc, 'btn-empty-clipboard');
  const btnEmptyOpen = getEl<HTMLButtonElement>(doc, 'btn-empty-open');
  const btnEmptyPaste = getEl<HTMLButtonElement>(doc, 'btn-empty-paste');
  const documentContainer = getEl<HTMLElement>(doc, 'document-container');
  const docTitle = getEl<HTMLHeadingElement>(doc, 'doc-title');
  const docByline = getEl<HTMLParagraphElement>(doc, 'doc-byline');
  const readerBlocks = getEl<HTMLDivElement>(doc, 'reader-blocks');
  const btnFollowReading = getEl<HTMLButtonElement>(doc, 'btn-follow-reading');

  const progressBarTrack = getEl<HTMLDivElement>(doc, 'progress-bar-track');
  const progressBarFill = getEl<HTMLDivElement>(doc, 'progress-bar-fill');
  const chunkCounter = getEl<HTMLSpanElement>(doc, 'chunk-counter');
  const timeElapsed = getEl<HTMLSpanElement>(doc, 'time-elapsed');
  const timeRemaining = getEl<HTMLSpanElement>(doc, 'time-remaining');

  const btnPrevPara = getEl<HTMLButtonElement>(doc, 'btn-prev-para');
  const btnPrevSent = getEl<HTMLButtonElement>(doc, 'btn-prev-sent');
  const btnPlayPause = getEl<HTMLButtonElement>(doc, 'btn-play-pause');
  const btnStop = getEl<HTMLButtonElement>(doc, 'btn-stop');
  const btnNextSent = getEl<HTMLButtonElement>(doc, 'btn-next-sent');
  const btnNextPara = getEl<HTMLButtonElement>(doc, 'btn-next-para');

  const btnSpeedDown = getEl<HTMLButtonElement>(doc, 'btn-speed-down');
  const speedSlider = getEl<HTMLInputElement>(doc, 'speed-slider');
  const btnSpeedUp = getEl<HTMLButtonElement>(doc, 'btn-speed-up');
  const speedLabel = getEl<HTMLSpanElement>(doc, 'speed-label');
  const speedPresets = doc.getElementById('speed-presets');
  const globalDropOverlay = getEl<HTMLDivElement>(doc, 'global-drop-overlay');

  let renderedDocId: string | null = null;
  let renderedDocKey = '';
  let lastAutoScrolledChunkKey = '';
  let isProgrammaticScroll = false;
  let programmaticScrollTimer: ReturnType<typeof setTimeout> | null = null;
  let selectedOverrideLang = 'en-US';
  let customLanguageTags: string[] = [];
  let lastRenderedVoiceOptionsKey = '';
  let lastRenderedDocLangKey = '';
  let lastAttemptedUrl = '';
  let manualDocLangOverride = 'auto';
  let dragDepth = 0;

  const cleanups: Array<() => void> = [];

  function dispatch(action: UiAction): void {
    state = reduceUiState(state, action);
    render();
  }

  function applyTheme(): void {
    doc.documentElement.dataset.theme = state.effectiveTheme;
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
    const d = state.document;
    const pb = state.playback;

    if (d) {
      badgeSource.hidden = false;
      badgeSource.textContent = formatSourceLabel(d.sourceType);

      badgeLangs.hidden = false;
      const langs =
        d.detectedLanguages.length > 0
          ? d.detectedLanguages
          : [d.primaryLanguage.language];
      badgeLangs.textContent = langs.join(' + ');

      docLangOverrideWrap.hidden = false;
      const langChoices = buildLanguageDropdownList(
        d,
        state.settings.voicePreferences,
      );
      const docLangKey = JSON.stringify({
        langChoices,
        manualDocLangOverride,
        primary: d.primaryLanguage.language,
      });
      if (docLangKey !== lastRenderedDocLangKey) {
        lastRenderedDocLangKey = docLangKey;
        docLangSelect.textContent = '';

        const autoOpt = doc.createElement('option');
        autoOpt.value = 'auto';
        autoOpt.textContent = `Auto (${d.primaryLanguage.language})`;
        docLangSelect.appendChild(autoOpt);

        for (const tag of langChoices) {
          const opt = doc.createElement('option');
          opt.value = tag;
          opt.textContent = tag;
          docLangSelect.appendChild(opt);
        }
        docLangSelect.value =
          manualDocLangOverride !== 'auto' &&
          langChoices.includes(manualDocLangOverride)
            ? manualDocLangOverride
            : 'auto';
      }
    } else {
      badgeSource.hidden = true;
      badgeLangs.hidden = true;
      docLangOverrideWrap.hidden = true;
      lastRenderedDocLangKey = '';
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

    const card = formatErrorCard(err.code, err.message, err.url);
    errorCard.hidden = false;

    if (err.code === 'CORP_POLICY_BLOCKED') {
      errorTitle.textContent = 'Sign-In or SSO Required';
      errorBody.textContent = err.message;
    } else if (err.code === 'ACTIVE_TAB_REQUIRED') {
      errorTitle.textContent = 'Browser Automation Permission Needed';
      errorBody.textContent = err.message;
    } else if (err.code === 'NO_ACTIVE_TAB') {
      errorTitle.textContent = 'No Active Browser Tab Detected';
      errorBody.textContent = err.message;
    } else {
      errorTitle.textContent = card.title;
      errorBody.textContent = err.message || card.body;
    }

    if (err.url) {
      errorUrl.hidden = false;
      errorUrl.textContent = err.url;
    } else {
      errorUrl.hidden = true;
      errorUrl.textContent = '';
    }

    errorActions.textContent = '';
    const addActionBtn = (
      label: string,
      primary: boolean,
      onClick: () => void,
    ): void => {
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = primary ? 'cr-btn cr-btn-primary' : 'cr-btn';
      btn.textContent = label;
      btn.addEventListener('click', onClick);
      errorActions.appendChild(btn);
    };

    if (
      err.code === 'GDOCS_EXPORT_FORBIDDEN' ||
      err.code === 'CORP_POLICY_BLOCKED'
    ) {
      addActionBtn('Read Clipboard', true, () => {
        void host.readClipboard();
      });
      addActionBtn('Capture Browser', false, () => {
        void host.captureActiveBrowser();
      });
      addActionBtn('Open File…', false, () => {
        void handleOpenFileClick();
      });
      addActionBtn('Paste Text', false, () => {
        dispatch({ type: 'OPEN_PASTE_FROM_ERROR' });
        pasteTextarea.focus();
      });
      addActionBtn('Dismiss', false, () => {
        host.clearError();
      });
      return;
    }

    for (const action of card.actions) {
      addActionBtn(action.label, Boolean(action.primary), () => {
        if (action.id === 'paste') {
          dispatch({ type: 'OPEN_PASTE_FROM_ERROR' });
          pasteTextarea.focus();
        } else if (action.id === 'retry-auto' || action.id === 'retry-article') {
          if (lastAttemptedUrl) {
            void host.readUrl(lastAttemptedUrl);
          } else {
            void host.captureActiveBrowser();
          }
        } else {
          host.clearError();
        }
      });
    }
  }

  function renderDocumentBlocks(d: DocumentModel): void {
    docTitle.textContent = d.title;
    if (d.byline) {
      docByline.hidden = false;
      docByline.textContent = d.byline;
    } else {
      docByline.hidden = true;
      docByline.textContent = '';
    }

    const chunksByBlock = new Map<string, SpeechChunk[]>();
    for (const chunk of d.chunks) {
      const list = chunksByBlock.get(chunk.blockId);
      if (list) {
        list.push(chunk);
      } else {
        chunksByBlock.set(chunk.blockId, [chunk]);
      }
    }

    readerBlocks.textContent = '';
    let activeUl: HTMLUListElement | null = null;

    for (const block of d.blocks) {
      const el = doc.createElement(block.kind);
      el.className = `cr-block cr-block-${block.kind}`;
      el.dataset.blockId = block.id;
      el.tabIndex = 0;

      const blockChunks = chunksByBlock.get(block.id);
      if (blockChunks && blockChunks.length > 0) {
        blockChunks.forEach((chunk, idx) => {
          if (idx > 0) {
            el.appendChild(doc.createTextNode(' '));
          }
          const span = doc.createElement('span');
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
          activeUl = doc.createElement('ul');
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

  function renderOutlineItems(d: DocumentModel): void {
    outlineList.textContent = '';
    const items = buildOutlineViewItems(d, state.playback.currentChunkIndex);
    if (items.length === 0) {
      const empty = doc.createElement('p');
      empty.className = 'cr-empty-desc';
      empty.textContent = 'No headings detected in this document.';
      outlineList.appendChild(empty);
      return;
    }

    for (const item of items) {
      const btn = doc.createElement('button');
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

  function syncActiveHighlights(d: DocumentModel, pb: PlaybackState): void {
    const activeChunkIdx =
      d.chunks.length > 0
        ? Math.max(0, Math.min(d.chunks.length - 1, pb.currentChunkIndex))
        : -1;
    const activeBlockId =
      activeChunkIdx >= 0
        ? d.chunks[activeChunkIdx]?.blockId ?? pb.currentBlockId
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

    const activeItems = buildOutlineViewItems(d, activeChunkIdx);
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

    const chunkKey = `${d.docId}:${activeChunkIdx}`;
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
    const d = state.document;
    if (!d || d.chunks.length === 0) {
      emptyState.hidden = false;
      documentContainer.hidden = true;
      btnFollowReading.hidden = true;
      if (renderedDocId !== null) {
        readerBlocks.textContent = '';
        outlineList.textContent = '';
        renderedDocId = null;
        renderedDocKey = '';
        lastAutoScrolledChunkKey = '';
      }
      return;
    }

    emptyState.hidden = true;
    documentContainer.hidden = false;

    const docKey = `${d.docId}:${d.detectedLanguages.join(',')}`;
    if (renderedDocKey !== docKey) {
      if (renderedDocId !== d.docId) {
        manualDocLangOverride = 'auto';
      }
      renderedDocId = d.docId;
      renderedDocKey = docKey;
      lastAutoScrolledChunkKey = '';
      renderDocumentBlocks(d);
      renderOutlineItems(d);
    }

    syncActiveHighlights(d, state.playback);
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
      const opt = doc.createElement('option');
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
    const autoOpt = doc.createElement('option');
    autoOpt.value = '';
    autoOpt.textContent = 'Automatic (best match)';
    voiceOverrideSelect.appendChild(autoOpt);

    const appendVoices = (voices: VoiceInfo[]): void => {
      for (const v of voices) {
        const opt = doc.createElement('option');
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
      const savedOpt = doc.createElement('option');
      savedOpt.value = currentPref;
      savedOpt.textContent = `${currentPref} (saved)`;
      voiceOverrideSelect.appendChild(savedOpt);
    }
    voiceOverrideSelect.value = currentPref;

    voiceOverridesList.textContent = '';
    for (const [lang, voiceId] of Object.entries(
      state.settings.voicePreferences,
    )) {
      const li = doc.createElement('li');
      li.className = 'cr-override-chip';
      const txt = doc.createElement('span');
      txt.textContent = `${lang}: ${voiceId}`;
      const removeBtn = doc.createElement('button');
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
    const saved = await host.updateSettings(partial);
    dispatch({ type: 'SETTINGS_UPDATED', settings: saved });
  }

  async function handleDroppedOrSelectedFile(file: File): Promise<void> {
    const lowerName = file.name.toLowerCase();
    const isPdf =
      lowerName.endsWith('.pdf') || file.type === 'application/pdf';

    if (isPdf) {
      const buffer = await file.arrayBuffer();
      await host.loadRawFile(file.name, new Uint8Array(buffer), file.type, {
        autoPlay: true,
      });
    } else {
      const textContent = await file.text();
      await host.loadRawFile(file.name, textContent, file.type, {
        autoPlay: true,
      });
    }
    dispatch({ type: 'TOGGLE_PASTE_PANEL', open: false });
  }

  async function handleOpenFileClick(): Promise<void> {
    if (host.bridge.mode === 'macos-native') {
      const opened = await host.openFileDialog({ autoPlay: true });
      if (opened) {
        dispatch({ type: 'TOGGLE_PASTE_PANEL', open: false });
      }
      return;
    }
    fileInput.click();
  }

  async function handleReadUrlSubmit(): Promise<void> {
    const raw = urlInput.value.trim();
    if (!raw) {
      return;
    }
    lastAttemptedUrl = raw;
    await host.readUrl(raw, { autoPlay: true });
  }

  function applySnapshot(snapshot: DesktopSnapshot): void {
    if (snapshot.document?.url && /^https?:/i.test(snapshot.document.url)) {
      urlInput.value = snapshot.document.url;
    }
    dispatch({
      type: 'SNAPSHOT_RECEIVED',
      document: snapshot.document,
      playback: snapshot.playback,
      isExtracting: snapshot.isExtracting,
      extractionError: snapshot.extractionError,
      extractionNotice: snapshot.extractionNotice ?? null,
    });
  }

  function bindEventListeners(): void {
    const on = <K extends keyof HTMLElementEventMap>(
      target: HTMLElement | Document | Window,
      type: K | string,
      listener: EventListenerOrEventListenerObject,
      opts?: boolean | AddEventListenerOptions,
    ): void => {
      target.addEventListener(type, listener, opts);
      cleanups.push(() => target.removeEventListener(type, listener, opts));
    };

    on(btnCaptureBrowser, 'click', () => {
      void host.captureActiveBrowser({ autoPlay: true });
    });
    on(btnEmptyCapture, 'click', () => {
      void host.captureActiveBrowser({ autoPlay: true });
    });

    on(btnReadClipboard, 'click', () => {
      void host.readClipboard({ autoPlay: true });
    });
    on(btnEmptyClipboard, 'click', () => {
      void host.readClipboard({ autoPlay: true });
    });

    on(btnOpenFile, 'click', () => {
      void handleOpenFileClick();
    });
    on(btnEmptyOpen, 'click', () => {
      void handleOpenFileClick();
    });

    on(urlForm, 'submit', (e) => {
      e.preventDefault();
      void handleReadUrlSubmit();
    });

    on(btnTogglePaste, 'click', () => {
      dispatch({ type: 'TOGGLE_PASTE_PANEL' });
    });
    on(btnEmptyPaste, 'click', () => {
      dispatch({ type: 'TOGGLE_PASTE_PANEL', open: true });
      pasteTextarea.focus();
    });
    on(btnClosePaste, 'click', () => {
      dispatch({ type: 'TOGGLE_PASTE_PANEL', open: false });
    });

    on(btnToggleOutline, 'click', () => {
      dispatch({ type: 'TOGGLE_OUTLINE' });
    });
    on(btnCloseOutline, 'click', () => {
      dispatch({ type: 'TOGGLE_OUTLINE', open: false });
    });

    on(btnToggleSettings, 'click', () => {
      const opening = !state.settingsOpen;
      dispatch({ type: 'TOGGLE_SETTINGS', open: opening });
      if (opening) {
        void host.refreshVoices();
      }
    });
    on(btnCloseSettings, 'click', () => {
      dispatch({ type: 'TOGGLE_SETTINGS', open: false });
    });

    on(btnToggleTheme, 'click', () => {
      const nextTheme: ThemeMode =
        state.effectiveTheme === 'dark' ? 'light' : 'dark';
      void updateSettings({ theme: nextTheme });
    });

    on(btnDismissNotice, 'click', () => {
      host.clearNotice();
    });

    on(docLangSelect, 'change', () => {
      const chosen = docLangSelect.value;
      manualDocLangOverride = chosen === 'auto' ? 'auto' : normalizeBcp47(chosen) || 'auto';
      void host.setDocumentLanguage(manualDocLangOverride);
    });

    // Dropzone & Global Window Drop
    on(dropZone, 'dragover', (e) => {
      e.preventDefault();
      dropZone.classList.add('is-dragover');
    });
    on(dropZone, 'dragleave', () => {
      dropZone.classList.remove('is-dragover');
    });
    on(dropZone, 'drop', (e) => {
      const de = e as DragEvent;
      de.preventDefault();
      de.stopPropagation();
      dragDepth = 0;
      globalDropOverlay.hidden = true;
      dropZone.classList.remove('is-dragover');
      const file = de.dataTransfer?.files?.[0];
      if (file) {
        void handleDroppedOrSelectedFile(file);
      }
    });

    if (win) {
      on(win, 'dragenter', (e) => {
        const de = e as DragEvent;
        if (de.dataTransfer?.types && !Array.from(de.dataTransfer.types).includes('Files')) {
          return;
        }
        de.preventDefault();
        dragDepth += 1;
        globalDropOverlay.hidden = false;
      });
      on(win, 'dragover', (e) => {
        e.preventDefault();
      });
      on(win, 'dragleave', (e) => {
        e.preventDefault();
        dragDepth = Math.max(0, dragDepth - 1);
        if (dragDepth === 0) {
          globalDropOverlay.hidden = true;
        }
      });
      on(win, 'drop', (e) => {
        const de = e as DragEvent;
        de.preventDefault();
        dragDepth = 0;
        globalDropOverlay.hidden = true;
        const file = de.dataTransfer?.files?.[0];
        if (file) {
          void handleDroppedOrSelectedFile(file);
        }
      });
    }

    on(fileInput, 'change', () => {
      const file = fileInput.files?.[0];
      if (file) {
        void handleDroppedOrSelectedFile(file);
        fileInput.value = '';
      }
    });

    on(btnReadPasted, 'click', () => {
      void (async () => {
        const loaded = await host.loadPlainOrMarkdownText(pasteTextarea.value, {
          title: pasteTitleInput.value.trim() || undefined,
          url: 'paste://text',
          sourceType: 'paste',
          autoPlay: true,
        });
        if (loaded) {
          dispatch({ type: 'TOGGLE_PASTE_PANEL', open: false });
        }
      })();
    });

    // Outline click-to-jump
    on(outlineList, 'click', (e) => {
      const btn = (e.target as HTMLElement | null)?.closest<HTMLElement>(
        '[data-block-id]',
      );
      const blockId = btn?.dataset.blockId;
      if (!blockId) {
        return;
      }
      dispatch({ type: 'SET_USER_SCROLLED_AWAY', value: false });
      void host.jumpToBlock(blockId, true);
    });

    // Reader click / Enter on paragraph to jump
    on(readerBlocks, 'click', (e) => {
      const blockEl = (e.target as HTMLElement | null)?.closest<HTMLElement>(
        '[data-block-id]',
      );
      const blockId = blockEl?.dataset.blockId;
      if (!blockId) {
        return;
      }
      dispatch({ type: 'SET_USER_SCROLLED_AWAY', value: false });
      void host.jumpToBlock(blockId, true);
    });
    on(readerBlocks, 'keydown', (e) => {
      const ke = e as KeyboardEvent;
      if (ke.key !== 'Enter') {
        return;
      }
      const blockEl = (ke.target as HTMLElement | null)?.closest<HTMLElement>(
        '[data-block-id]',
      );
      const blockId = blockEl?.dataset.blockId;
      if (!blockId) {
        return;
      }
      ke.preventDefault();
      dispatch({ type: 'SET_USER_SCROLLED_AWAY', value: false });
      void host.jumpToBlock(blockId, true);
    });

    // Auto-scroll away detection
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
    on(readerViewport, 'wheel', markUserScrollIfActive, { passive: true });
    on(readerViewport, 'touchmove', markUserScrollIfActive, { passive: true });
    on(
      readerViewport,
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

    on(btnFollowReading, 'click', () => {
      dispatch({ type: 'SET_USER_SCROLLED_AWAY', value: false });
      scrollActiveChunkIntoView('smooth');
    });

    // Transport Controls
    on(btnPlayPause, 'click', () => {
      void host.togglePlayPause();
    });
    on(btnStop, 'click', () => {
      host.stop();
    });
    on(btnPrevSent, 'click', () => {
      void host.prevSentence();
    });
    on(btnNextSent, 'click', () => {
      void host.nextSentence();
    });
    on(btnPrevPara, 'click', () => {
      void host.prevParagraph();
    });
    on(btnNextPara, 'click', () => {
      void host.nextParagraph();
    });

    // Speed Controls
    on(speedSlider, 'input', () => {
      const val = Number.parseFloat(speedSlider.value);
      void host.setSpeed(val);
    });
    on(btnSpeedDown, 'click', () => {
      const current = state.playback.speed || state.settings.playbackSpeed;
      void host.setSpeed(current - SPEED_STEP);
    });
    on(btnSpeedUp, 'click', () => {
      const current = state.playback.speed || state.settings.playbackSpeed;
      void host.setSpeed(current + SPEED_STEP);
    });
    if (speedPresets) {
      on(speedPresets, 'click', (e) => {
        const target = e.target as HTMLElement | null;
        const btn = target?.closest<HTMLButtonElement>('.cr-speed-preset');
        if (!btn) {
          return;
        }
        const val = Number.parseFloat(btn.dataset.speed ?? '');
        if (Number.isFinite(val)) {
          void host.setSpeed(val);
        }
      });
    }

    // Settings & Voices
    on(btnTestVoice, 'click', () => {
      const chosenVoice = voiceOverrideSelect.value.trim() || undefined;
      void host.testVoice(selectedOverrideLang, chosenVoice);
    });
    on(btnRefreshVoices, 'click', () => {
      void host.refreshVoices();
    });
    on(voiceLangSelect, 'change', () => {
      selectedOverrideLang = voiceLangSelect.value;
      renderVoiceOverrideControls();
    });
    on(voiceOverrideSelect, 'change', () => {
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
    on(btnAddLangTag, 'click', () => {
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
    on(btnClearLangOverride, 'click', () => {
      const nextPrefs = clearVoiceOverrideForLanguage(
        state.settings.voicePreferences,
        selectedOverrideLang,
        'reset',
      );
      void updateSettings({ voicePreferences: nextPrefs });
    });

    on(settingTheme, 'change', () => {
      void updateSettings({ theme: settingTheme.value as ThemeMode });
    });
    on(settingPerParagraphLang, 'change', () => {
      void updateSettings({
        perParagraphLanguageDetection: settingPerParagraphLang.checked,
      });
    });
    on(settingAutoScroll, 'change', () => {
      void updateSettings({
        autoScroll: settingAutoScroll.checked,
      });
    });

    // Keyboard shortcuts (protected against editable inputs by mapShortcutAction)
    on(doc, 'keydown', (e) => {
      const ke = e as KeyboardEvent;
      const action = mapShortcutAction(ke);
      if (!action) {
        return;
      }

      switch (action) {
        case 'toggle-play-pause':
          ke.preventDefault();
          void host.togglePlayPause();
          break;
        case 'prev-sentence':
          ke.preventDefault();
          void host.prevSentence();
          break;
        case 'next-sentence':
          ke.preventDefault();
          void host.nextSentence();
          break;
        case 'prev-paragraph':
          ke.preventDefault();
          void host.prevParagraph();
          break;
        case 'next-paragraph':
          ke.preventDefault();
          void host.nextParagraph();
          break;
        case 'speed-up':
          ke.preventDefault();
          void host.setSpeed(
            (state.playback.speed || state.settings.playbackSpeed) + SPEED_STEP,
          );
          break;
        case 'speed-down':
          ke.preventDefault();
          void host.setSpeed(
            (state.playback.speed || state.settings.playbackSpeed) - SPEED_STEP,
          );
          break;
        case 'toggle-outline':
          ke.preventDefault();
          dispatch({ type: 'TOGGLE_OUTLINE' });
          break;
        case 'toggle-theme':
          ke.preventDefault();
          void updateSettings({
            theme: state.effectiveTheme === 'dark' ? 'light' : 'dark',
          });
          break;
        case 'escape':
          ke.preventDefault();
          if (state.outlineOpen || state.settingsOpen || state.pastePanelOpen) {
            dispatch({ type: 'TOGGLE_OUTLINE', open: false });
            dispatch({ type: 'TOGGLE_SETTINGS', open: false });
            dispatch({ type: 'TOGGLE_PASTE_PANEL', open: false });
          } else {
            host.stop();
          }
          break;
      }
    });

    // System color scheme listener
    if (mediaDarkQuery && typeof mediaDarkQuery.addEventListener === 'function') {
      const onThemeChange = (ev: MediaQueryListEvent) => {
        dispatch({
          type: 'SYSTEM_THEME_CHANGED',
          systemPrefersDark: ev.matches,
        });
      };
      mediaDarkQuery.addEventListener('change', onThemeChange);
      cleanups.push(() =>
        mediaDarkQuery.removeEventListener('change', onThemeChange),
      );
    }

    // Host subscriptions
    cleanups.push(
      host.onSnapshot((snap) => {
        applySnapshot(snap);
      }),
      host.onPlaybackState((pb) => {
        dispatch({ type: 'PLAYBACK_STATE_RECEIVED', playback: pb });
      }),
      host.onSettingsChange((settings) => {
        dispatch({ type: 'SETTINGS_UPDATED', settings });
      }),
      host.onVoicesLoaded((voices) => {
        dispatch({ type: 'VOICES_LOADED', voices });
      }),
      host.onMenuAction((action) => {
        switch (action) {
          case 'open-file':
            void handleOpenFileClick();
            break;
          case 'read-clipboard':
            void host.readClipboard({ autoPlay: true });
            break;
          case 'capture-browser':
            void host.captureActiveBrowser({ autoPlay: true });
            break;
          case 'play-pause':
            void host.togglePlayPause();
            break;
          case 'stop':
            host.stop();
            break;
          case 'prev-sentence':
            void host.prevSentence();
            break;
          case 'next-sentence':
            void host.nextSentence();
            break;
          case 'prev-paragraph':
            void host.prevParagraph();
            break;
          case 'next-paragraph':
            void host.nextParagraph();
            break;
          case 'toggle-outline':
            dispatch({ type: 'TOGGLE_OUTLINE' });
            break;
          case 'toggle-settings':
            dispatch({ type: 'TOGGLE_SETTINGS' });
            break;
          case 'toggle-theme':
            void updateSettings({
              theme: state.effectiveTheme === 'dark' ? 'light' : 'dark',
            });
            break;
        }
      }),
    );
  }

  async function init(): Promise<void> {
    bindEventListeners();
    render();
    await host.init();
    applySnapshot(host.getSnapshot());
    dispatch({ type: 'SETTINGS_UPDATED', settings: host.getSettings() });
    dispatch({ type: 'VOICES_LOADED', voices: host.getVoices() });
  }

  function dispose(): void {
    for (const fn of cleanups.splice(0, cleanups.length)) {
      fn();
    }
    if (programmaticScrollTimer !== null) {
      clearTimeout(programmaticScrollTimer);
      programmaticScrollTimer = null;
    }
    host.dispose();
  }

  return {
    host,
    init,
    dispose,
    getState: () => state,
  };
}

if (
  typeof document !== 'undefined' &&
  document.getElementById('app') &&
  !(globalThis as { __CR_SKIP_DESKTOP_AUTO_BOOT__?: boolean })
    .__CR_SKIP_DESKTOP_AUTO_BOOT__
) {
  const controller = createDesktopAppController();
  void controller.init();
}
