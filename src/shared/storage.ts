import {
  DEFAULT_SETTINGS,
  SETTINGS_STORAGE_KEY,
  clampSpeed,
} from './constants.js';
import type {
  ExtensionSettings,
  ThemeMode,
  VoicePreferenceMap,
} from './types.js';

export interface StorageArea {
  get(
    keys?: string | string[] | Record<string, unknown> | null,
  ): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
}

export interface SettingsStore {
  get(): Promise<ExtensionSettings>;
  set(settings: ExtensionSettings): Promise<ExtensionSettings>;
  update(partial: Partial<ExtensionSettings>): Promise<ExtensionSettings>;
  reset(): Promise<ExtensionSettings>;
}

const VALID_THEMES = new Set<ThemeMode>(['system', 'light', 'dark']);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeVoicePreferences(raw: unknown): VoicePreferenceMap {
  if (!isPlainRecord(raw)) {
    return {};
  }
  const normalized: VoicePreferenceMap = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof key === 'string' && typeof value === 'string') {
      const trimmedKey = key.trim();
      const trimmedVal = value.trim();
      if (trimmedKey.length > 0 && trimmedVal.length > 0) {
        normalized[trimmedKey] = trimmedVal;
      }
    }
  }
  return normalized;
}

export function normalizeSettings(raw: unknown): ExtensionSettings {
  if (!isPlainRecord(raw)) {
    return {
      ...DEFAULT_SETTINGS,
      voicePreferences: {},
    };
  }

  const voicePreferences = normalizeVoicePreferences(raw.voicePreferences);

  const playbackSpeed =
    typeof raw.playbackSpeed === 'number' && Number.isFinite(raw.playbackSpeed)
      ? clampSpeed(raw.playbackSpeed)
      : DEFAULT_SETTINGS.playbackSpeed;

  const theme: ThemeMode =
    typeof raw.theme === 'string' && VALID_THEMES.has(raw.theme as ThemeMode)
      ? (raw.theme as ThemeMode)
      : DEFAULT_SETTINGS.theme;

  const autoScroll =
    typeof raw.autoScroll === 'boolean'
      ? raw.autoScroll
      : DEFAULT_SETTINGS.autoScroll;

  const pageHighlight =
    typeof raw.pageHighlight === 'boolean'
      ? raw.pageHighlight
      : DEFAULT_SETTINGS.pageHighlight;

  const perParagraphLanguageDetection =
    typeof raw.perParagraphLanguageDetection === 'boolean'
      ? raw.perParagraphLanguageDetection
      : DEFAULT_SETTINGS.perParagraphLanguageDetection;

  return {
    voicePreferences,
    playbackSpeed,
    theme,
    autoScroll,
    pageHighlight,
    perParagraphLanguageDetection,
  };
}

function getDefaultStorageArea(): StorageArea {
  if (typeof chrome !== 'undefined' && chrome.storage?.local) {
    return chrome.storage.local;
  }
  throw new Error(
    'chrome.storage.local is unavailable; pass a StorageArea to createSettingsStore()',
  );
}

export function createSettingsStore(storageArea?: StorageArea): SettingsStore {
  const area = (): StorageArea => storageArea ?? getDefaultStorageArea();

  return {
    async get(): Promise<ExtensionSettings> {
      try {
        const result = await area().get(SETTINGS_STORAGE_KEY);
        return normalizeSettings(result?.[SETTINGS_STORAGE_KEY]);
      } catch {
        return normalizeSettings(undefined);
      }
    },

    async set(settings: ExtensionSettings): Promise<ExtensionSettings> {
      const normalized = normalizeSettings(settings);
      await area().set({ [SETTINGS_STORAGE_KEY]: normalized });
      return normalized;
    },

    async update(
      partial: Partial<ExtensionSettings>,
    ): Promise<ExtensionSettings> {
      const current = await this.get();
      const merged: ExtensionSettings = normalizeSettings({
        ...current,
        ...partial,
        voicePreferences:
          partial.voicePreferences !== undefined
            ? partial.voicePreferences
            : current.voicePreferences,
      });
      await area().set({ [SETTINGS_STORAGE_KEY]: merged });
      return merged;
    },

    async reset(): Promise<ExtensionSettings> {
      const defaults = normalizeSettings(undefined);
      await area().set({ [SETTINGS_STORAGE_KEY]: defaults });
      return defaults;
    },
  };
}
