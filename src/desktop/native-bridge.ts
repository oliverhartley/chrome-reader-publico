import { normalizeBcp47 } from '../language/language-detector.js';
import type { StorageArea } from '../shared/storage.js';
import type { VoiceInfo } from '../shared/types.js';

export type DesktopPlatformMode = 'macos-native' | 'browser-fallback';

export interface DesktopFetchResult {
  ok: boolean;
  status: number;
  url: string;
  contentType: string;
  isBase64: boolean;
  body: string;
  error?: string;
}

export interface DesktopClipboardData {
  text: string;
  html?: string;
}

export interface DesktopOpenedFile {
  name: string;
  path?: string;
  mimeType?: string;
  byteLength: number;
  isBase64: boolean;
  data: string;
}

export interface DesktopBrowserCapture {
  browser: string;
  url: string;
  title: string;
  selectionText?: string;
  html?: string;
  error?: string;
}

export interface DesktopSpeechSpeakParams {
  utteranceId: string;
  text: string;
  lang: string;
  voiceId?: string;
  rate: number;
  pitch: number;
}

export type DesktopMenuAction =
  | 'open-file'
  | 'read-clipboard'
  | 'capture-browser'
  | 'play-pause'
  | 'stop'
  | 'prev-sentence'
  | 'next-sentence'
  | 'prev-paragraph'
  | 'next-paragraph'
  | 'toggle-outline'
  | 'toggle-settings'
  | 'toggle-theme';

export type DesktopBridgeEvent =
  | { type: 'speech:start'; utteranceId: string }
  | { type: 'speech:end'; utteranceId: string }
  | { type: 'speech:cancel'; utteranceId: string }
  | { type: 'speech:error'; utteranceId: string; message: string }
  | { type: 'file:open'; file: DesktopOpenedFile }
  | { type: 'file:error'; name?: string; message: string }
  | { type: 'menu:action'; action: DesktopMenuAction };

export interface DesktopBridge {
  readonly mode: DesktopPlatformMode;
  appReady(): Promise<{ version?: string; platform?: string }>;
  fetchUrl(url: string): Promise<DesktopFetchResult>;
  readClipboard(): Promise<DesktopClipboardData>;
  captureActiveBrowser(): Promise<DesktopBrowserCapture>;
  openFileDialog(): Promise<DesktopOpenedFile | null>;
  storageGet(keys?: string | string[] | null): Promise<Record<string, unknown>>;
  storageSet(items: Record<string, unknown>): Promise<void>;
  listVoices(): Promise<VoiceInfo[]>;
  speak(params: DesktopSpeechSpeakParams): Promise<void>;
  stopSpeech(): Promise<void>;
  subscribe(listener: (event: DesktopBridgeEvent) => void): () => void;
}

export interface WebKitMessageHandlerLike {
  postMessage(message: unknown): void;
}

export interface BridgeWindowLike {
  webkit?: {
    messageHandlers?: {
      chromeReader?: WebKitMessageHandlerLike;
    };
  };
  localStorage?: Pick<Storage, 'getItem' | 'setItem' | 'key' | 'length'>;
  navigator?: {
    clipboard?: {
      readText?: () => Promise<string>;
      read?: () => Promise<
        Array<{
          types: readonly string[];
          getType: (type: string) => Promise<{ text: () => Promise<string> }>;
        }>
      >;
    };
  };
  __crBridgeReceive?: (payload: BridgeResponseEnvelope) => void;
  __crBridgeEvent?: (event: DesktopBridgeEvent) => void;
}

export interface BridgeResponseEnvelope {
  id: string;
  ok: boolean;
  result?: unknown;
  error?: string;
}

export interface NativeBridgeOptions {
  windowObj?: BridgeWindowLike;
  defaultTimeoutMs?: number;
}

export interface BrowserFallbackBridgeOptions {
  windowObj?: BridgeWindowLike;
  fetchImpl?: typeof fetch;
  storageBacking?: Map<string, string>;
}

const CHUNK_SIZE = 0x8000;

export function encodeBytesToBase64(bytes: Uint8Array): string {
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
    const end = Math.min(i + CHUNK_SIZE, bytes.length);
    let chunk = '';
    for (let j = i; j < end; j += 1) {
      chunk += String.fromCharCode(bytes[j]);
    }
    parts.push(chunk);
  }
  const binary = parts.join('');
  if (typeof globalThis.btoa === 'function') {
    return globalThis.btoa(binary);
  }
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64');
  }
  throw new Error('Base64 encoding unavailable in this environment.');
}

function getDefaultWindow(): BridgeWindowLike | undefined {
  if (typeof window !== 'undefined') {
    return window as unknown as BridgeWindowLike;
  }
  return undefined;
}

export function hasNativeMacBridge(win?: BridgeWindowLike): boolean {
  const w = win ?? getDefaultWindow();
  return Boolean(
    w?.webkit?.messageHandlers?.chromeReader &&
      typeof w.webkit.messageHandlers.chromeReader.postMessage === 'function',
  );
}

/**
 * Creates a DesktopBridge wired to WKWebView's `webkit.messageHandlers.chromeReader`
 * and global callback hooks `__crBridgeReceive` / `__crBridgeEvent`.
 */
export function createNativeMacBridge(
  options: NativeBridgeOptions = {},
): DesktopBridge {
  const win = options.windowObj ?? getDefaultWindow();
  const handler = win?.webkit?.messageHandlers?.chromeReader;
  if (!win || !handler || typeof handler.postMessage !== 'function') {
    throw new Error('Native WKWebView chromeReader message handler is unavailable.');
  }

  let nextReqId = 1;
  const defaultTimeoutMs = options.defaultTimeoutMs ?? 30_000;
  const listeners = new Set<(event: DesktopBridgeEvent) => void>();
  const pending = new Map<
    string,
    {
      resolve: (value: unknown) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout> | null;
    }
  >();

  win.__crBridgeReceive = (payload: BridgeResponseEnvelope) => {
    if (!payload || typeof payload.id !== 'string') {
      return;
    }
    const entry = pending.get(payload.id);
    if (!entry) {
      return;
    }
    pending.delete(payload.id);
    if (entry.timer !== null) {
      clearTimeout(entry.timer);
    }
    if (payload.ok) {
      entry.resolve(payload.result);
    } else {
      entry.reject(new Error(payload.error || 'Native macOS bridge call failed.'));
    }
  };

  win.__crBridgeEvent = (event: DesktopBridgeEvent) => {
    if (!event || typeof event !== 'object' || typeof event.type !== 'string') {
      return;
    }
    for (const listener of listeners) {
      try {
        listener(event);
      } catch {
        // Isolate listener failures
      }
    }
  };

  const invoke = <T>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs: number | null = defaultTimeoutMs,
  ): Promise<T> => {
    const id = `cr_${nextReqId++}`;
    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      if (timeoutMs !== null && timeoutMs > 0) {
        timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`Native macOS bridge timeout calling ${method}()`));
        }, timeoutMs);
      }

      pending.set(id, {
        resolve: resolve as (val: unknown) => void,
        reject,
        timer,
      });

      try {
        handler.postMessage(JSON.stringify({ id, method, params }));
      } catch (err) {
        pending.delete(id);
        if (timer !== null) {
          clearTimeout(timer);
        }
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  };

  return {
    mode: 'macos-native',

    appReady(): Promise<{ version?: string; platform?: string }> {
      return invoke('appReady');
    },

    fetchUrl(url: string): Promise<DesktopFetchResult> {
      return invoke('fetchUrl', { url }, 40_000);
    },

    readClipboard(): Promise<DesktopClipboardData> {
      return invoke('readClipboard');
    },

    captureActiveBrowser(): Promise<DesktopBrowserCapture> {
      return invoke('captureActiveBrowser', {}, 20_000);
    },

    openFileDialog(): Promise<DesktopOpenedFile | null> {
      // Interactive file picker dialog can remain open while user browses.
      return invoke('openFileDialog', {}, null);
    },

    storageGet(keys?: string | string[] | null): Promise<Record<string, unknown>> {
      return invoke('storageGet', { keys: keys ?? null });
    },

    storageSet(items: Record<string, unknown>): Promise<void> {
      return invoke('storageSet', { items });
    },

    async listVoices(): Promise<VoiceInfo[]> {
      const raw = await invoke<VoiceInfo[]>('listVoices');
      if (!Array.isArray(raw)) {
        return [];
      }
      return raw
        .filter((v) => v && typeof v.id === 'string' && typeof v.name === 'string')
        .map((v) => ({
          ...v,
          lang: normalizeBcp47(v.lang) || v.lang || 'en-US',
          engine: 'web-speech' as const,
          supportsSsmlProsody: false,
          supportsSsmlEmphasis: false,
        }));
    },

    speak(params: DesktopSpeechSpeakParams): Promise<void> {
      return invoke('speak', { ...params }, 15_000);
    },

    stopSpeech(): Promise<void> {
      return invoke('stopSpeech');
    },

    subscribe(listener: (event: DesktopBridgeEvent) => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/**
 * Fallback bridge used when running in a standard web browser or Node/JSDOM tests
 * without the native WKWebView host.
 */
export function createBrowserFallbackBridge(
  options: BrowserFallbackBridgeOptions = {},
): DesktopBridge {
  const win = options.windowObj ?? getDefaultWindow();
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const memoryStore = options.storageBacking ?? new Map<string, string>();
  const listeners = new Set<(event: DesktopBridgeEvent) => void>();

  const readKeyRaw = (key: string): string | null => {
    try {
      if (win?.localStorage) {
        return win.localStorage.getItem(key);
      }
    } catch {
      // Fallback to in-memory map
    }
    return memoryStore.get(key) ?? null;
  };

  const writeKeyRaw = (key: string, value: string): void => {
    try {
      if (win?.localStorage) {
        win.localStorage.setItem(key, value);
        return;
      }
    } catch {
      // Fallback to in-memory map
    }
    memoryStore.set(key, value);
  };

  const listAllKeys = (): string[] => {
    try {
      if (win?.localStorage) {
        const keys: string[] = [];
        for (let i = 0; i < win.localStorage.length; i += 1) {
          const k = win.localStorage.key(i);
          if (k !== null) keys.push(k);
        }
        return keys;
      }
    } catch {
      // Fallback to in-memory map
    }
    return [...memoryStore.keys()];
  };

  return {
    mode: 'browser-fallback',

    async appReady() {
      return { platform: 'browser-fallback' };
    },

    async fetchUrl(rawUrl: string): Promise<DesktopFetchResult> {
      let parsed: URL;
      try {
        parsed = new URL(rawUrl);
      } catch {
        return {
          ok: false,
          status: 0,
          url: rawUrl,
          contentType: '',
          isBase64: false,
          body: '',
          error: 'Invalid URL.',
        };
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return {
          ok: false,
          status: 0,
          url: rawUrl,
          contentType: '',
          isBase64: false,
          body: '',
          error: 'Only http:// and https:// URLs can be fetched.',
        };
      }
      if (typeof fetchImpl !== 'function') {
        return {
          ok: false,
          status: 0,
          url: rawUrl,
          contentType: '',
          isBase64: false,
          body: '',
          error: 'Fetch API is unavailable in this environment.',
        };
      }

      try {
        const res = await fetchImpl(parsed.toString());
        const finalUrl = res.url || parsed.toString();
        const contentType = res.headers?.get('content-type') ?? '';
        const isPdf =
          /application\/pdf/i.test(contentType) ||
          /\.pdf(?:[?#]|$)/i.test(finalUrl);

        if (isPdf) {
          const buf = await res.arrayBuffer();
          const bytes = new Uint8Array(buf);
          return {
            ok: res.ok,
            status: res.status,
            url: finalUrl,
            contentType: contentType || 'application/pdf',
            isBase64: true,
            body: encodeBytesToBase64(bytes),
            ...(!res.ok ? { error: `HTTP ${res.status}` } : {}),
          };
        }

        const text = await res.text();
        return {
          ok: res.ok,
          status: res.status,
          url: finalUrl,
          contentType: contentType || 'text/html',
          isBase64: false,
          body: text,
          ...(!res.ok ? { error: `HTTP ${res.status}` } : {}),
        };
      } catch (err) {
        return {
          ok: false,
          status: 0,
          url: parsed.toString(),
          contentType: '',
          isBase64: false,
          body: '',
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },

    async readClipboard(): Promise<DesktopClipboardData> {
      const clipboard = win?.navigator?.clipboard;
      if (!clipboard) {
        throw new Error('Clipboard API is unavailable in this environment.');
      }

      if (typeof clipboard.read === 'function') {
        try {
          const items = await clipboard.read();
          let html = '';
          let text = '';
          for (const item of items) {
            if (!html && item.types.includes('text/html')) {
              const blob = await item.getType('text/html');
              html = await blob.text();
            }
            if (!text && item.types.includes('text/plain')) {
              const blob = await item.getType('text/plain');
              text = await blob.text();
            }
          }
          if (text || html) {
            return {
              text,
              ...(html ? { html } : {}),
            };
          }
        } catch {
          // Fall back to readText below
        }
      }

      if (typeof clipboard.readText === 'function') {
        const text = await clipboard.readText();
        return { text };
      }

      throw new Error('Clipboard read permission was not granted.');
    },

    async captureActiveBrowser(): Promise<DesktopBrowserCapture> {
      return {
        browser: '',
        url: '',
        title: '',
        error:
          'Active browser tab capture is only available when running inside Chrome Reader.app on macOS.',
      };
    },

    async openFileDialog(): Promise<DesktopOpenedFile | null> {
      return null;
    },

    async storageGet(
      keys?: string | string[] | null,
    ): Promise<Record<string, unknown>> {
      const targetKeys =
        keys === undefined || keys === null
          ? listAllKeys()
          : Array.isArray(keys)
            ? keys
            : [keys];
      const out: Record<string, unknown> = {};
      for (const k of targetKeys) {
        const raw = readKeyRaw(k);
        if (raw === null) {
          continue;
        }
        try {
          out[k] = JSON.parse(raw);
        } catch {
          out[k] = raw;
        }
      }
      return out;
    },

    async storageSet(items: Record<string, unknown>): Promise<void> {
      for (const [k, v] of Object.entries(items)) {
        writeKeyRaw(k, JSON.stringify(v));
      }
    },

    async listVoices(): Promise<VoiceInfo[]> {
      return [];
    },

    async speak(): Promise<void> {
      throw new Error('NATIVE_SPEECH_UNAVAILABLE');
    },

    async stopSpeech(): Promise<void> {
      // No-op in browser fallback
    },

    subscribe(listener: (event: DesktopBridgeEvent) => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export function createDesktopBridge(
  options: NativeBridgeOptions & BrowserFallbackBridgeOptions = {},
): DesktopBridge {
  if (hasNativeMacBridge(options.windowObj)) {
    return createNativeMacBridge(options);
  }
  return createBrowserFallbackBridge(options);
}

/**
 * Adapts DesktopBridge storage into the shared `StorageArea` interface expected by
 * `createSettingsStore()` in `src/shared/storage.ts`.
 */
export function createDesktopStorageArea(bridge: DesktopBridge): StorageArea {
  return {
    async get(keys) {
      if (
        keys !== null &&
        keys !== undefined &&
        typeof keys === 'object' &&
        !Array.isArray(keys)
      ) {
        const defaults = keys as Record<string, unknown>;
        const fetched = await bridge.storageGet(Object.keys(defaults));
        const merged: Record<string, unknown> = { ...defaults };
        for (const [k, v] of Object.entries(fetched)) {
          if (v !== undefined) {
            merged[k] = v;
          }
        }
        return merged;
      }
      return bridge.storageGet(keys ?? null);
    },
    async set(items) {
      await bridge.storageSet(items);
    },
  };
}
