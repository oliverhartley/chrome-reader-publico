import type { ExtensionSettings } from './types.js';

export const MIN_SPEED = 0.75;
export const MAX_SPEED = 2.5;
export const DEFAULT_SPEED = 1.0;
export const SPEED_STEP = 0.1;
export const SPEED_PRESETS = [0.8, 1.0, 1.1, 1.25, 1.5, 2.0] as const;

export const MAX_PDF_BYTES = 25 * 1024 * 1024;
export const MAX_CHUNK_CHARS = 260;

export const SETTINGS_STORAGE_KEY = 'chrome_reader_settings_v1';

export const PAGE_HIGHLIGHT_BLOCK_NAME = 'chrome-reader-block';
export const PAGE_HIGHLIGHT_CHUNK_NAME = 'chrome-reader-chunk';
export const PAGE_HIGHLIGHT_CSS = `
::highlight(chrome-reader-block) {
  background-color: rgba(59, 130, 246, 0.11);
}
::highlight(chrome-reader-chunk) {
  background-color: rgba(59, 130, 246, 0.26);
  text-decoration: underline;
  text-decoration-color: rgba(37, 99, 235, 0.85);
  text-decoration-thickness: 2px;
}
`.trim();

export function clampSpeed(value: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_SPEED;
  }
  const bounded = Math.min(MAX_SPEED, Math.max(MIN_SPEED, value));
  const rounded = Math.round(bounded * 20) / 20;
  return Number(rounded.toFixed(2));
}

export const DEFAULT_SETTINGS: ExtensionSettings = {
  voicePreferences: {},
  playbackSpeed: DEFAULT_SPEED,
  theme: 'system',
  autoScroll: true,
  pageHighlight: true,
  perParagraphLanguageDetection: true,
};
