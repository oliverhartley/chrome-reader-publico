import { extractGoogleDocs } from '../extraction/gdocs-extractor.js';
import { cleanSpokenText } from '../extraction/noise-filter.js';
import {
  baseLanguage,
  detectDocumentAndBlockLanguages,
  normalizeBcp47,
  type DetectLanguageFn,
} from '../language/language-detector.js';
import { detectLanguageOffline } from '../language/offline-detector.js';
import { resolveVoiceForLanguage } from '../language/voice-mapper.js';
import { buildDocumentModel } from '../parsing/prosody-builder.js';
import { decodeBase64ToBytes } from '../shared/base64.js';
import { DEFAULT_SPEED, MAX_PDF_BYTES, clampSpeed } from '../shared/constants.js';
import { createSettingsStore, normalizeSettings, type SettingsStore } from '../shared/storage.js';
import type {
  DocumentModel,
  ExtensionSettings,
  ExtractionErrorCode,
  LanguageDetectionResult,
  PlaybackState,
  RawBlock,
  SourceType,
  SpeechChunk,
  VoiceInfo,
} from '../shared/types.js';
import type { PdfGetDocumentDeps } from '../extraction/pdf-extractor.js';
import { SpeechEngine } from '../tts/speech-engine.js';
import type { WebSpeechDriverLike } from '../tts/tts-types.js';
import {
  extractFromClipboardHtml,
  extractFromHtmlDocument,
  extractFromMarkdown,
} from './markdown-extractor.js';
import {
  createDesktopBridge,
  createDesktopStorageArea,
  type DesktopBridge,
  type DesktopMenuAction,
  type DesktopOpenedFile,
  type DesktopPlatformMode,
} from './native-bridge.js';
import { NativeMacSpeechDriver } from './native-speech-driver.js';
import { extractDesktopPdfFromBytes } from './pdf-loader.js';

export interface DesktopExtractionErrorInfo {
  code: ExtractionErrorCode;
  message: string;
  url?: string;
}

export interface DesktopSnapshot {
  document: DocumentModel | null;
  playback: PlaybackState;
  isExtracting: boolean;
  extractionError: DesktopExtractionErrorInfo | null;
  extractionNotice?: DesktopExtractionErrorInfo | null;
  mode: DesktopPlatformMode;
}

export interface DesktopHostDeps {
  bridge?: DesktopBridge;
  settingsStore?: SettingsStore;
  speechDriver?: WebSpeechDriverLike;
  speechEngine?: SpeechEngine;
  pdfDeps?: PdfGetDocumentDeps;
  detectLanguage?: DetectLanguageFn;
  parseHtml?: (html: string, url: string) => Document;
  generateDocId?: () => string;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<boolean>;
  onSnapshot?: (snapshot: DesktopSnapshot) => void;
  onPlaybackState?: (state: PlaybackState) => void;
  onSettingsChange?: (settings: ExtensionSettings) => void;
  onVoicesLoaded?: (voices: VoiceInfo[]) => void;
  onMenuAction?: (action: DesktopMenuAction) => void;
}

const GDOCS_URL_RE = /docs\.google\.com\/document\/(?:u\/(\d+)\/)?d\/([^/?#]+)/i;

const SAMPLE_PHRASES_BY_BASE_LANG: Record<string, string> = {
  en: 'Hello! This is a preview of the selected Chrome Reader voice.',
  es: 'Hola. Esta es una vista previa de la voz seleccionada en Chrome Reader.',
  fr: 'Bonjour. Ceci est un aperçu de la voix sélectionnée dans Chrome Reader.',
  de: 'Hallo. Dies ist eine Vorschau der ausgewählten Stimme in Chrome Reader.',
  pt: 'Olá. Esta é uma prévia da voz selecionada no Chrome Reader.',
  it: 'Ciao. Questa è un’anteprima della voce selezionata in Chrome Reader.',
  nl: 'Hallo. Dit is een voorbeeld van de geselecteerde stem in Chrome Reader.',
  sv: 'Hej. Detta är en förhandsvisning av den valda rösten i Chrome Reader.',
  pl: 'Cześć. To jest podgląd wybranego głosu w aplikacji Chrome Reader.',
  tr: 'Merhaba. Bu, Chrome Reader için seçilen sesin önizlemesidir.',
  vi: 'Xin chào. Đây là bản nghe thử giọng đọc đã chọn trong Chrome Reader.',
  id: 'Halo. Ini adalah pratinjau suara yang dipilih di Chrome Reader.',
  ja: 'こんにちは。これは選択した音声のプレビューです。',
  ko: '안녕하세요. 선택한 음성의 미리 듣기입니다.',
  zh: '你好。这是所选语音的试听示例。',
  ar: 'مرحبًا. هذه معاينة للصوت المحدد.',
  ru: 'Здравствуйте. Это пример выбранного голоса.',
  uk: 'Вітаємо. Це попереднє прослуховування вибраного голосу.',
  hi: 'नमस्ते। यह चयनित आवाज़ का पूर्वावलोकन है।',
  el: 'Γεια σας. Αυτή είναι μια προεπισκόπηση της επιλεγμένης φωνής.',
  he: 'שלום. זוהי תצוגה מקדימה של הקול שנבחר.',
  th: 'สวัสดี นี่คือตัวอย่างเสียงที่เลือกไว้',
};

function defaultGenerateDocId(): string {
  if (
    typeof globalThis.crypto !== 'undefined' &&
    typeof globalThis.crypto.randomUUID === 'function'
  ) {
    return `doc_${globalThis.crypto.randomUUID()}`;
  }
  return `doc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function defaultParseHtml(html: string): Document {
  if (typeof globalThis.DOMParser === 'undefined') {
    throw new Error('DOMParser is unavailable in this environment.');
  }
  return new globalThis.DOMParser().parseFromString(html, 'text/html');
}

function isGoogleDocsUrl(url: string): boolean {
  return GDOCS_URL_RE.test(url);
}

export function isSsoOrLoginPage(url: string, html: string): boolean {
  const lowerUrl = (url || '').toLowerCase();
  if (
    lowerUrl.includes('accounts.google.com') ||
    lowerUrl.includes('login.microsoftonline.com')
  ) {
    return true;
  }
  if (/ServiceLogin|signin\/v2|accounts\.google\.com\/v3\/signin/i.test(html)) {
    return true;
  }
  if (
    /<title>\s*Sign in\s*-\s*Google Accounts\s*<\/title>/i.test(html) ||
    (/<form\b[^>]*\baction=["'][^"']*(?:ServiceLogin|signin|saml|sso)[^"']*["']/i.test(html) &&
      /<input\b[^>]*\btype=["']password["']/i.test(html))
  ) {
    return true;
  }
  return false;
}

export function normalizeInputUrl(rawUrl: string): string {
  const trimmed = (rawUrl ?? '').trim();
  if (!trimmed) {
    return '';
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    return trimmed;
  }
  if (/^[\w.-]+\.[a-zA-Z]{2,}(?:[/:?#]|$)/.test(trimmed)) {
    return `https://${trimmed}`;
  }
  return trimmed;
}

function decodeUtf8Bytes(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

function encodeUtf8Bytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function isPdfPayload(contentType: string, url: string, bytes?: Uint8Array): boolean {
  if (/application\/pdf/i.test(contentType) || /\.pdf(?:[?#]|$)/i.test(url)) {
    return true;
  }
  if (bytes && bytes.length >= 5) {
    return (
      bytes[0] === 0x25 && // %
      bytes[1] === 0x50 && // P
      bytes[2] === 0x44 && // D
      bytes[3] === 0x46 && // F
      bytes[4] === 0x2d // -
    );
  }
  return false;
}

function createBridgedFetch(bridge: DesktopBridge): typeof fetch {
  return (async (input: RequestInfo | URL): Promise<Response> => {
    const targetUrl =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

    const fetched = await bridge.fetchUrl(targetUrl);
    if (!fetched.ok && fetched.status === 0) {
      throw new Error(fetched.error || 'Network fetch failed');
    }

    const bodyInit = fetched.isBase64
      ? decodeBase64ToBytes(fetched.body)
      : fetched.body;

    const headers = new Headers();
    if (fetched.contentType) {
      headers.set('content-type', fetched.contentType);
    }

    const status = fetched.status || (fetched.ok ? 200 : 500);
    const res = new Response(bodyInit as BodyInit, {
      status,
      headers,
    });
    if (fetched.url && res.url !== fetched.url) {
      try {
        Object.defineProperty(res, 'url', { value: fetched.url });
      } catch {
        // Ignore if runtime makes Response.url non-configurable
      }
    }
    return res;
  }) as typeof fetch;
}

function formatVoicePreviewText(lang: string): string {
  const base = baseLanguage(lang) || 'en';
  return (
    SAMPLE_PHRASES_BY_BASE_LANG[base] ??
    SAMPLE_PHRASES_BY_BASE_LANG.en
  );
}

export class DesktopHost {
  readonly bridge: DesktopBridge;
  readonly settingsStore: SettingsStore;
  readonly speechDriver: WebSpeechDriverLike;
  readonly engine: SpeechEngine;

  private readonly pdfDeps?: PdfGetDocumentDeps;
  private readonly detectLanguage: DetectLanguageFn;
  private readonly parseHtml: (html: string, url: string) => Document;
  private readonly generateDocId: () => string;

  private readonly snapshotListeners = new Set<(s: DesktopSnapshot) => void>();
  private readonly playbackListeners = new Set<(p: PlaybackState) => void>();
  private readonly settingsListeners = new Set<(s: ExtensionSettings) => void>();
  private readonly voicesListeners = new Set<(v: VoiceInfo[]) => void>();
  private readonly menuListeners = new Set<(a: DesktopMenuAction) => void>();

  private settings: ExtensionSettings = normalizeSettings(undefined);
  private currentDoc: DocumentModel | null = null;
  private isExtracting = false;
  private extractionError: DesktopExtractionErrorInfo | null = null;
  private extractionNotice: DesktopExtractionErrorInfo | null = null;
  private availableVoices: VoiceInfo[] = [];
  private unsubBridge: (() => void) | null = null;
  private unsubEngine: (() => void) | null = null;
  private previewAbortController: AbortController | null = null;

  constructor(deps: DesktopHostDeps = {}) {
    this.bridge = deps.bridge ?? createDesktopBridge();
    this.settingsStore =
      deps.settingsStore ??
      createSettingsStore(createDesktopStorageArea(this.bridge));
    this.speechDriver =
      deps.speechDriver ??
      new NativeMacSpeechDriver({
        bridge: this.bridge,
      });
    this.pdfDeps = deps.pdfDeps;
    this.detectLanguage = deps.detectLanguage ?? detectLanguageOffline;
    this.parseHtml =
      deps.parseHtml ?? ((html: string) => defaultParseHtml(html));
    this.generateDocId = deps.generateDocId ?? defaultGenerateDocId;

    this.engine =
      deps.speechEngine ??
      new SpeechEngine({
        webSpeechDriver: this.speechDriver,
        sleep: deps.sleep,
      });

    if (deps.onSnapshot) this.snapshotListeners.add(deps.onSnapshot);
    if (deps.onPlaybackState) this.playbackListeners.add(deps.onPlaybackState);
    if (deps.onSettingsChange) this.settingsListeners.add(deps.onSettingsChange);
    if (deps.onVoicesLoaded) this.voicesListeners.add(deps.onVoicesLoaded);
    if (deps.onMenuAction) this.menuListeners.add(deps.onMenuAction);

    this.unsubEngine = this.engine.subscribe((pb) => {
      for (const listener of this.playbackListeners) {
        try {
          listener(pb);
        } catch {
          // Isolate listener errors
        }
      }
    });
  }

  onSnapshot(listener: (snapshot: DesktopSnapshot) => void): () => void {
    this.snapshotListeners.add(listener);
    return () => this.snapshotListeners.delete(listener);
  }

  onPlaybackState(listener: (state: PlaybackState) => void): () => void {
    this.playbackListeners.add(listener);
    return () => this.playbackListeners.delete(listener);
  }

  onSettingsChange(listener: (settings: ExtensionSettings) => void): () => void {
    this.settingsListeners.add(listener);
    return () => this.settingsListeners.delete(listener);
  }

  onVoicesLoaded(listener: (voices: VoiceInfo[]) => void): () => void {
    this.voicesListeners.add(listener);
    return () => this.voicesListeners.delete(listener);
  }

  onMenuAction(listener: (action: DesktopMenuAction) => void): () => void {
    this.menuListeners.add(listener);
    return () => this.menuListeners.delete(listener);
  }

  getSnapshot(): DesktopSnapshot {
    return {
      document: this.currentDoc,
      playback: this.engine.getState(),
      isExtracting: this.isExtracting,
      extractionError: this.extractionError ? { ...this.extractionError } : null,
      extractionNotice: this.extractionNotice
        ? { ...this.extractionNotice }
        : null,
      mode: this.bridge.mode,
    };
  }

  getSettings(): ExtensionSettings {
    return normalizeSettings(this.settings);
  }

  getVoices(): VoiceInfo[] {
    return [...this.availableVoices];
  }

  private emitSnapshot(): void {
    const snap = this.getSnapshot();
    for (const listener of this.snapshotListeners) {
      try {
        listener(snap);
      } catch {
        // Isolate listener error
      }
    }
  }

  private setExtractionError(
    code: ExtractionErrorCode,
    message: string,
    url?: string,
  ): void {
    this.isExtracting = false;
    this.extractionError = {
      code,
      message,
      ...(url ? { url } : {}),
    };
    this.extractionNotice = null;
    this.emitSnapshot();
  }

  private startExtracting(): void {
    this.isExtracting = true;
    this.extractionError = null;
    this.extractionNotice = null;
    this.emitSnapshot();
  }

  async init(): Promise<void> {
    if (!this.unsubBridge) {
      this.unsubBridge = this.bridge.subscribe((ev) => {
        if (ev.type === 'file:open') {
          void this.loadOpenedFile(ev.file, { autoPlay: false });
        } else if (ev.type === 'file:error') {
          this.setExtractionError(
            'PDF_FETCH_FAILED',
            ev.message || 'Unable to open dropped file.',
          );
        } else if (ev.type === 'menu:action') {
          for (const listener of this.menuListeners) {
            try {
              listener(ev.action);
            } catch {
              // Isolate listener errors
            }
          }
        }
      });
    }

    this.settings = await this.settingsStore.get();
    this.engine.updateSettings(this.settings);
    for (const listener of this.settingsListeners) {
      try {
        listener(this.getSettings());
      } catch {
        // Ignore
      }
    }

    await this.bridge.appReady().catch(() => ({}));
    await this.refreshVoices();
    this.emitSnapshot();
  }

  dispose(): void {
    this.previewAbortController?.abort();
    this.previewAbortController = null;
    this.engine.stop();
    this.unsubBridge?.();
    this.unsubBridge = null;
    this.unsubEngine?.();
    this.unsubEngine = null;
  }

  async refreshVoices(): Promise<VoiceInfo[]> {
    try {
      const voices = await this.engine.listVoices();
      this.availableVoices = voices;
    } catch {
      this.availableVoices = [];
    }
    for (const listener of this.voicesListeners) {
      try {
        listener(this.getVoices());
      } catch {
        // Ignore
      }
    }
    return this.getVoices();
  }

  async updateSettings(
    partial: Partial<ExtensionSettings>,
  ): Promise<ExtensionSettings> {
    const saved = await this.settingsStore.update(partial);
    this.settings = saved;
    this.engine.updateSettings(saved);
    for (const listener of this.settingsListeners) {
      try {
        listener(this.getSettings());
      } catch {
        // Ignore
      }
    }
    return this.getSettings();
  }

  private async commitExtractedBlocks(params: {
    title: string;
    url: string;
    sourceType: SourceType;
    blocks: RawBlock[];
    byline?: string;
    htmlLang?: string;
    autoPlay?: boolean;
    notice?: DesktopExtractionErrorInfo | null;
  }): Promise<DocumentModel | null> {
    if (params.blocks.length === 0) {
      this.setExtractionError(
        'EMPTY_CONTENT',
        'No readable content could be extracted.',
        params.url,
      );
      return null;
    }

    this.previewAbortController?.abort();
    this.previewAbortController = null;

    const { primaryLanguage, blockLanguages } =
      await detectDocumentAndBlockLanguages(params.blocks, params.htmlLang, {
        perParagraph: this.settings.perParagraphLanguageDetection,
        detectFn: this.detectLanguage,
      });

    const doc = buildDocumentModel({
      docId: this.generateDocId(),
      title: cleanSpokenText(params.title) || params.url || 'Untitled Document',
      url: params.url,
      sourceType: params.sourceType,
      ...(params.byline ? { byline: params.byline } : {}),
      blocks: params.blocks,
      primaryLanguage,
      blockLanguages,
    });

    if (doc.chunks.length === 0) {
      this.setExtractionError(
        'EMPTY_CONTENT',
        'No speakable sentences remained after text cleaning.',
        params.url,
      );
      return null;
    }

    this.currentDoc = doc;
    this.isExtracting = false;
    this.extractionError = null;
    this.extractionNotice = params.notice ?? null;

    this.engine.loadDocument(doc, this.settings, {
      autoPlay: params.autoPlay ?? true,
      initialSpeed: this.engine.getState().speed || this.settings.playbackSpeed,
    });
    this.emitSnapshot();
    return doc;
  }

  async loadPlainOrMarkdownText(
    rawText: string,
    options: {
      title?: string;
      url?: string;
      sourceType?: SourceType;
      autoPlay?: boolean;
    } = {},
  ): Promise<DocumentModel | null> {
    const url = options.url ?? 'paste://text';
    this.startExtracting();
    try {
      const parsed = extractFromMarkdown(rawText, options.title);
      if (parsed.blocks.length === 0) {
        this.setExtractionError(
          'EMPTY_CONTENT',
          'No readable text was found in the provided text or Markdown.',
          url,
        );
        return null;
      }
      return await this.commitExtractedBlocks({
        title: parsed.title,
        url,
        sourceType: options.sourceType ?? 'paste',
        blocks: parsed.blocks,
        autoPlay: options.autoPlay,
      });
    } catch (err) {
      this.setExtractionError(
        'UNKNOWN',
        err instanceof Error ? err.message : 'Failed to parse text.',
        url,
      );
      return null;
    }
  }

  async loadHtmlContent(
    html: string,
    options: {
      url?: string;
      title?: string;
      sourceType?: SourceType;
      isClipboardFragment?: boolean;
      autoPlay?: boolean;
    } = {},
  ): Promise<DocumentModel | null> {
    const url = options.url ?? 'paste://html';
    this.startExtracting();
    try {
      if (isSsoOrLoginPage(url, html)) {
        this.setExtractionError(
          isGoogleDocsUrl(url) ? 'GDOCS_EXPORT_FORBIDDEN' : 'CORP_POLICY_BLOCKED',
          'This URL redirected to a sign-in or SSO page. Standalone URL fetching cannot reuse browser cookies. Try Capture Browser, copy text in your browser and click Read Clipboard, Paste Text, or download the document as HTML/PDF and drop it here.',
          url,
        );
        return null;
      }

      const domParser: DOMParser = {
        parseFromString: (str: string) => this.parseHtml(str, url),
      } as DOMParser;

      const parsed = options.isClipboardFragment
        ? extractFromClipboardHtml(html, {
            url,
            title: options.title,
            domParser,
          })
        : extractFromHtmlDocument(html, url, {
            title: options.title,
            domParser,
          });

      if (parsed.blocks.length === 0) {
        this.setExtractionError(
          'EMPTY_CONTENT',
          'No readable article or semantic blocks were found in this HTML.',
          url,
        );
        return null;
      }

      return await this.commitExtractedBlocks({
        title: parsed.title,
        url,
        sourceType: options.sourceType ?? 'article',
        byline: parsed.byline,
        htmlLang: parsed.htmlLang,
        blocks: parsed.blocks,
        autoPlay: options.autoPlay,
      });
    } catch (err) {
      this.setExtractionError(
        'UNKNOWN',
        err instanceof Error ? err.message : 'Failed to extract HTML content.',
        url,
      );
      return null;
    }
  }

  async loadPdfBytes(
    bytes: Uint8Array,
    title: string,
    url: string,
    options: { autoPlay?: boolean } = {},
  ): Promise<DocumentModel | null> {
    this.startExtracting();
    const extracted = await extractDesktopPdfFromBytes(
      bytes,
      title,
      url,
      this.pdfDeps,
    );
    if (extracted.kind === 'error') {
      this.setExtractionError(extracted.errorCode, extracted.message, extracted.url);
      return null;
    }
    if (extracted.kind !== 'blocks') {
      this.setExtractionError('PDF_FETCH_FAILED', 'Unexpected PDF payload.', url);
      return null;
    }
    return this.commitExtractedBlocks({
      title: extracted.title,
      url: extracted.url,
      sourceType: 'pdf',
      htmlLang: extracted.htmlLang,
      blocks: extracted.blocks,
      autoPlay: options.autoPlay,
    });
  }

  async loadRawFile(
    name: string,
    data: Uint8Array | string,
    mimeType = '',
    options: { autoPlay?: boolean; url?: string } = {},
  ): Promise<DocumentModel | null> {
    const lowerName = name.toLowerCase();
    const url = options.url ?? `local-file://${name}`;
    const isPdf =
      lowerName.endsWith('.pdf') || mimeType.toLowerCase() === 'application/pdf';

    if (isPdf) {
      const bytes =
        typeof data === 'string' ? encodeUtf8Bytes(data) : data;
      return this.loadPdfBytes(bytes, name, url, options);
    }

    const text = typeof data === 'string' ? data : decodeUtf8Bytes(data);
    const isHtml =
      lowerName.endsWith('.html') ||
      lowerName.endsWith('.htm') ||
      lowerName.endsWith('.xhtml') ||
      mimeType.toLowerCase().includes('text/html');

    if (isHtml) {
      return this.loadHtmlContent(text, {
        url,
        title: name.replace(/\.(?:html?|xhtml)$/i, ''),
        sourceType: 'article',
        autoPlay: options.autoPlay,
      });
    }

    return this.loadPlainOrMarkdownText(text, {
      title: name.replace(/\.(?:txt|md|markdown)$/i, ''),
      url,
      sourceType: 'paste',
      autoPlay: options.autoPlay,
    });
  }

  async loadOpenedFile(
    file: DesktopOpenedFile,
    options: { autoPlay?: boolean } = {},
  ): Promise<DocumentModel | null> {
    const url = file.path ? `file://${file.path}` : `local-file://${file.name}`;
    if (file.byteLength > MAX_PDF_BYTES) {
      const limitMb = Math.round(MAX_PDF_BYTES / (1024 * 1024));
      this.setExtractionError(
        'PDF_TOO_LARGE',
        `File exceeds the ${limitMb} MB size limit.`,
        url,
      );
      return null;
    }

    if (file.isBase64) {
      const bytes = decodeBase64ToBytes(file.data);
      return this.loadRawFile(file.name, bytes, file.mimeType ?? '', {
        ...options,
        url,
      });
    }

    return this.loadRawFile(file.name, file.data, file.mimeType ?? '', {
      ...options,
      url,
    });
  }

  private async readGoogleDocsUrl(
    url: string,
    options: { fallbackTitle?: string; html?: string; autoPlay?: boolean } = {},
  ): Promise<DocumentModel | null> {
    const stubDoc = this.parseHtml(
      options.html ??
        `<!doctype html><html><head><title>${options.fallbackTitle ?? 'Google Docs'}</title></head><body></body></html>`,
      url,
    );
    if (
      stubDoc &&
      !stubDoc.defaultView?.DOMParser &&
      typeof globalThis.DOMParser === 'undefined'
    ) {
      const parseHtmlFn = this.parseHtml;
      const ParserShim = function () {
        return {
          parseFromString: (str: string) => parseHtmlFn(str, url),
        };
      } as unknown as typeof DOMParser;
      try {
        Object.defineProperty(stubDoc, 'defaultView', {
          value: { DOMParser: ParserShim },
          configurable: true,
        });
      } catch {
        // Ignore if non-configurable
      }
    }

    const bridgedFetch = createBridgedFetch(this.bridge);
    const payload = await extractGoogleDocs(stubDoc, url, {
      mode: 'auto',
      fetchImpl: bridgedFetch,
    });

    if (payload.kind === 'blocks') {
      return this.commitExtractedBlocks({
        title: payload.title,
        url: payload.url,
        sourceType: payload.sourceType,
        byline: payload.byline,
        htmlLang: payload.htmlLang,
        blocks: payload.blocks,
        autoPlay: options.autoPlay,
      });
    }

    if (payload.kind === 'error') {
      if (payload.errorCode === 'GDOCS_EXPORT_FORBIDDEN') {
        this.setExtractionError(
          'GDOCS_EXPORT_FORBIDDEN',
          'This Google Doc requires authentication or SSO (or restricts export). Standalone desktop URL fetch cannot access browser session cookies. Instead: select text in the Doc and copy (Cmd+C) then click Read Clipboard, use Capture Browser, or choose File -> Download -> Web Page (.html) or PDF and drop it here.',
          url,
        );
      } else {
        this.setExtractionError(payload.errorCode, payload.message, url);
      }
      return null;
    }

    return null;
  }

  async readUrl(
    rawUrl: string,
    options: { autoPlay?: boolean; fallbackTitle?: string } = {},
  ): Promise<DocumentModel | null> {
    const normalized = normalizeInputUrl(rawUrl);
    if (!normalized) {
      this.setExtractionError(
        'UNSUPPORTED_URL',
        'Enter an https:// or http:// URL to read.',
      );
      return null;
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(normalized);
    } catch {
      this.setExtractionError(
        'UNSUPPORTED_URL',
        `Invalid URL: ${normalized}`,
        normalized,
      );
      return null;
    }

    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      this.setExtractionError(
        'UNSUPPORTED_URL',
        'Only http:// and https:// URLs can be fetched. For local files, use Open File… or drag and drop the file onto the window.',
        normalized,
      );
      return null;
    }

    this.startExtracting();

    try {
      if (isGoogleDocsUrl(parsedUrl.toString())) {
        return await this.readGoogleDocsUrl(parsedUrl.toString(), options);
      }

      const fetched = await this.bridge.fetchUrl(parsedUrl.toString());
      if (!fetched.ok && fetched.status === 0) {
        this.setExtractionError(
          'PDF_FETCH_FAILED',
          fetched.error || 'Failed to fetch URL.',
          fetched.url || parsedUrl.toString(),
        );
        return null;
      }

      const finalUrl = fetched.url || parsedUrl.toString();
      const bytes = fetched.isBase64
        ? decodeBase64ToBytes(fetched.body)
        : undefined;

      if (isPdfPayload(fetched.contentType, finalUrl, bytes)) {
        const pdfBytes = bytes ?? encodeUtf8Bytes(fetched.body);
        if (!fetched.ok) {
          this.setExtractionError(
            'PDF_FETCH_FAILED',
            `Failed to fetch PDF (HTTP ${fetched.status}).`,
            finalUrl,
          );
          return null;
        }
        return await this.loadPdfBytes(
          pdfBytes,
          options.fallbackTitle || finalUrl,
          finalUrl,
          options,
        );
      }

      const textBody = bytes ? decodeUtf8Bytes(bytes) : fetched.body;

      if (isSsoOrLoginPage(finalUrl, textBody)) {
        this.setExtractionError(
          'CORP_POLICY_BLOCKED',
          'This page redirected to a sign-in / SSO login wall. Desktop URL fetch does not share browser cookies. Try Capture Browser (if already signed in), copy text (Cmd+C) and click Read Clipboard, or download the page/PDF and drop it here.',
          finalUrl,
        );
        return null;
      }

      if (!fetched.ok) {
        this.setExtractionError(
          'UNKNOWN',
          `Failed to load URL (HTTP ${fetched.status}).`,
          finalUrl,
        );
        return null;
      }

      const isPlainOrMd =
        /text\/(?:plain|markdown)/i.test(fetched.contentType) ||
        (/\.(?:md|markdown|txt)(?:[?#]|$)/i.test(finalUrl) &&
          !/^\s*(?:<!doctype\s+html|<html)/i.test(textBody));

      if (isPlainOrMd) {
        return await this.loadPlainOrMarkdownText(textBody, {
          title: options.fallbackTitle,
          url: finalUrl,
          sourceType: 'paste',
          autoPlay: options.autoPlay,
        });
      }

      return await this.loadHtmlContent(textBody, {
        url: finalUrl,
        title: options.fallbackTitle,
        sourceType: 'article',
        autoPlay: options.autoPlay,
      });
    } catch (err) {
      this.setExtractionError(
        'UNKNOWN',
        err instanceof Error ? err.message : 'Failed to fetch URL.',
        normalized,
      );
      return null;
    }
  }

  async captureActiveBrowser(
    options: { autoPlay?: boolean } = {},
  ): Promise<DocumentModel | null> {
    this.startExtracting();
    try {
      const cap = await this.bridge.captureActiveBrowser();
      if (cap.error && !cap.selectionText && !cap.html && !cap.url) {
        const lowerErr = cap.error.toLowerCase();
        if (lowerErr.includes('-1743') || lowerErr.includes('not authorized')) {
          this.setExtractionError(
            'ACTIVE_TAB_REQUIRED',
            'macOS blocked Automation access to your browser (-1743). Allow Chrome Reader under System Settings -> Privacy & Security -> Automation, or copy text (Cmd+C) and click Read Clipboard.',
          );
          return null;
        }
        this.setExtractionError('NO_ACTIVE_TAB', cap.error);
        return null;
      }

      if (cap.selectionText && cap.selectionText.trim().length > 0) {
        return await this.loadPlainOrMarkdownText(cap.selectionText, {
          title: cap.title || cap.url || 'Browser Selection',
          url: cap.url || 'browser://selection',
          sourceType: 'selection',
          autoPlay: options.autoPlay,
        });
      }

      if (cap.html && cap.html.trim().length > 0) {
        const targetUrl = cap.url || 'browser://active-tab';
        if (isGoogleDocsUrl(targetUrl)) {
          return await this.readGoogleDocsUrl(targetUrl, {
            fallbackTitle: cap.title,
            html: cap.html,
            autoPlay: options.autoPlay,
          });
        }
        return await this.loadHtmlContent(cap.html, {
          url: targetUrl,
          title: cap.title,
          sourceType: 'article',
          autoPlay: options.autoPlay,
        });
      }

      if (cap.url && /^https?:/i.test(cap.url)) {
        return await this.readUrl(cap.url, {
          autoPlay: options.autoPlay,
          fallbackTitle: cap.title,
        });
      }

      this.setExtractionError(
        'EMPTY_CONTENT',
        cap.error ||
          'No readable URL, selection, or page content was returned by the active browser. Try copying text (Cmd+C) and clicking Read Clipboard.',
        cap.url,
      );
      return null;
    } catch (err) {
      this.setExtractionError(
        'UNKNOWN',
        err instanceof Error ? err.message : 'Browser capture failed.',
      );
      return null;
    }
  }

  async readClipboard(
    options: { autoPlay?: boolean } = {},
  ): Promise<DocumentModel | null> {
    this.startExtracting();
    try {
      const clip = await this.bridge.readClipboard();
      if (clip.html && /<[a-z][\s\S]*>/i.test(clip.html)) {
        const domParser: DOMParser = {
          parseFromString: (str: string) =>
            this.parseHtml(str, 'clipboard://html'),
        } as DOMParser;
        const parsed = extractFromClipboardHtml(clip.html, {
          url: 'clipboard://html',
          domParser,
        });
        if (parsed.blocks.length > 0) {
          return await this.commitExtractedBlocks({
            title: parsed.title,
            url: 'clipboard://html',
            sourceType: 'paste',
            htmlLang: parsed.htmlLang,
            blocks: parsed.blocks,
            autoPlay: options.autoPlay,
          });
        }
      }

      if (clip.text && clip.text.trim().length > 0) {
        return await this.loadPlainOrMarkdownText(clip.text, {
          url: 'clipboard://text',
          sourceType: 'paste',
          autoPlay: options.autoPlay,
        });
      }

      this.setExtractionError(
        'EMPTY_CONTENT',
        'Clipboard is empty or contains no readable text.',
      );
      return null;
    } catch (err) {
      this.setExtractionError(
        'EMPTY_CONTENT',
        err instanceof Error
          ? `Unable to read clipboard: ${err.message}`
          : 'Unable to read clipboard.',
      );
      return null;
    }
  }

  async openFileDialog(
    options: { autoPlay?: boolean } = {},
  ): Promise<DocumentModel | null> {
    const opened = await this.bridge.openFileDialog();
    if (!opened) {
      return null;
    }
    return this.loadOpenedFile(opened, options);
  }

  /**
   * Manually overrides (or resets to `'auto'`) the active document's spoken language
   * without losing reading position.
   */
  async setDocumentLanguage(langTag: string): Promise<DocumentModel | null> {
    if (!this.currentDoc) {
      return null;
    }
    const prevDoc = this.currentDoc;
    const prevState = this.engine.getState();
    const wasPlaying =
      prevState.status === 'playing' || prevState.status === 'loading';
    const currentChunkIdx = prevState.currentChunkIndex;

    const rawBlocks: RawBlock[] = prevDoc.blocks.map((b) => ({
      kind: b.kind,
      text: b.text,
      ...(b.headingLevel !== undefined ? { headingLevel: b.headingLevel } : {}),
      ...(b.pageNumber !== undefined ? { pageNumber: b.pageNumber } : {}),
      ...(b.listIndex !== undefined ? { listIndex: b.listIndex } : {}),
      ...(b.isListEnd !== undefined ? { isListEnd: b.isListEnd } : {}),
    }));

    let primaryLanguage: LanguageDetectionResult;
    let blockLanguages: Record<string, string> = {};

    const trimmed = (langTag ?? '').trim();
    if (!trimmed || trimmed.toLowerCase() === 'auto') {
      const detected = await detectDocumentAndBlockLanguages(
        rawBlocks,
        undefined,
        {
          perParagraph: this.settings.perParagraphLanguageDetection,
          detectFn: this.detectLanguage,
        },
      );
      primaryLanguage = detected.primaryLanguage;
      blockLanguages = detected.blockLanguages;
    } else {
      const canonical = normalizeBcp47(trimmed);
      if (!canonical) {
        return prevDoc;
      }
      primaryLanguage = {
        language: canonical,
        baseLanguage: baseLanguage(canonical),
        source: 'default',
        confidence: 100,
        isReliable: true,
      };
    }

    const updatedDoc = buildDocumentModel({
      docId: prevDoc.docId,
      title: prevDoc.title,
      url: prevDoc.url,
      sourceType: prevDoc.sourceType,
      ...(prevDoc.byline ? { byline: prevDoc.byline } : {}),
      blocks: rawBlocks,
      primaryLanguage,
      blockLanguages,
    });

    this.currentDoc = updatedDoc;
    this.engine.loadDocument(updatedDoc, this.settings, {
      autoPlay: wasPlaying,
      initialChunkIndex: Math.min(
        Math.max(0, currentChunkIdx),
        Math.max(0, updatedDoc.chunks.length - 1),
      ),
      initialSpeed: prevState.speed || this.settings.playbackSpeed,
    });
    this.emitSnapshot();
    return updatedDoc;
  }

  async testVoice(
    targetLang: string,
    explicitVoiceId?: string,
  ): Promise<void> {
    this.engine.pause();
    this.previewAbortController?.abort();
    const ac = new AbortController();
    this.previewAbortController = ac;

    const voices =
      this.availableVoices.length > 0
        ? this.availableVoices
        : await this.refreshVoices();

    const canonicalLang = normalizeBcp47(targetLang) || 'en-US';
    const overridePrefs = explicitVoiceId
      ? { ...this.settings.voicePreferences, [canonicalLang]: explicitVoiceId }
      : this.settings.voicePreferences;

    const resolved = resolveVoiceForLanguage(
      canonicalLang,
      voices,
      overridePrefs,
      { activeEngine: 'web-speech' },
    );

    const sampleText = formatVoicePreviewText(resolved.lang || canonicalLang);
    const previewChunk: SpeechChunk = {
      index: 0,
      blockId: 'preview_0',
      blockIndex: 0,
      blockKind: 'p',
      text: sampleText,
      ssml: `<speak>${sampleText}</speak>`,
      lang: resolved.lang || canonicalLang,
      prosody: {
        pauseBeforeMs: 0,
        pauseAfterMs: 0,
        rateMultiplier: 1.0,
        pitchSemitones: 0.0,
        emphasis: 'none',
      },
      isBlockStart: true,
      isBlockEnd: true,
      wordCount: sampleText.split(/\s+/).filter(Boolean).length,
      estimatedDurationMs: 2500,
    };

    const speed = this.engine.getState().speed || this.settings.playbackSpeed || DEFAULT_SPEED;
    try {
      await this.speechDriver.speak(
        previewChunk,
        resolved.voice,
        resolved.lang || canonicalLang,
        speed,
        ac.signal,
      );
    } finally {
      if (this.previewAbortController === ac) {
        this.previewAbortController = null;
      }
    }
  }

  async play(fromChunkIndex?: number): Promise<void> {
    this.previewAbortController?.abort();
    this.previewAbortController = null;
    await this.engine.play(fromChunkIndex);
  }

  pause(): void {
    this.previewAbortController?.abort();
    this.previewAbortController = null;
    this.engine.pause();
  }

  async resume(): Promise<void> {
    this.previewAbortController?.abort();
    this.previewAbortController = null;
    await this.engine.resume();
  }

  async togglePlayPause(): Promise<void> {
    const status = this.engine.getState().status;
    if (status === 'playing' || status === 'loading') {
      this.pause();
    } else if (status === 'paused') {
      await this.resume();
    } else if (status === 'completed') {
      await this.play(0);
    } else {
      await this.play();
    }
  }

  stop(): void {
    this.previewAbortController?.abort();
    this.previewAbortController = null;
    this.engine.stop();
  }

  async nextSentence(): Promise<void> {
    await this.engine.nextSentence();
  }

  async prevSentence(): Promise<void> {
    await this.engine.prevSentence();
  }

  async nextParagraph(): Promise<void> {
    await this.engine.nextParagraph();
  }

  async prevParagraph(): Promise<void> {
    await this.engine.prevParagraph();
  }

  async jumpToBlock(blockId: string, autoPlay = true): Promise<void> {
    await this.engine.jumpToBlock(blockId, autoPlay);
  }

  async setSpeed(nextSpeed: number): Promise<PlaybackState> {
    const clamped = clampSpeed(nextSpeed);
    const nextState = this.engine.setSpeed(clamped);
    await this.updateSettings({ playbackSpeed: clamped });
    return nextState;
  }

  clearError(): void {
    this.extractionError = null;
    this.emitSnapshot();
  }

  clearNotice(): void {
    this.extractionNotice = null;
    this.emitSnapshot();
  }
}

export function createDesktopHost(deps: DesktopHostDeps = {}): DesktopHost {
  return new DesktopHost(deps);
}
