import { normalizeBcp47 } from '../language/language-detector.js';
import type { SpeechChunk, VoiceInfo } from '../shared/types.js';
import type { PlaybackResult, WebSpeechDriverLike } from './tts-types.js';

const DEFAULT_VOICES_WAIT_MS = 200;
const MIN_WATCHDOG_MS = 15_000;

export interface SpeechSynthesisVoiceLike {
  voiceURI: string;
  name: string;
  lang: string;
  localService?: boolean;
  default?: boolean;
}

export interface SpeechSynthesisUtteranceLike {
  text: string;
  lang: string;
  voice: SpeechSynthesisVoiceLike | null;
  rate: number;
  pitch: number;
  onend: ((ev?: unknown) => void) | null;
  onerror: ((ev?: { error?: string; message?: string }) => void) | null;
}

export interface SpeechSynthesisLike {
  getVoices(): SpeechSynthesisVoiceLike[];
  speak(utterance: SpeechSynthesisUtteranceLike): void;
  cancel(): void;
  paused?: boolean;
  speaking?: boolean;
  pending?: boolean;
  addEventListener?(
    type: string,
    listener: () => void,
    options?: { once?: boolean },
  ): void;
  removeEventListener?(type: string, listener: () => void): void;
  onvoiceschanged?: (() => void) | null;
}

export interface WebSpeechDriverOptions {
  speechSynthesis?: SpeechSynthesisLike;
  createUtterance?: (text: string) => SpeechSynthesisUtteranceLike;
  voicesWaitTimeoutMs?: number;
  watchdogMs?: number;
}

export function formatUtteranceTextForSpeech(
  chunk: Pick<SpeechChunk, 'blockKind' | 'text'>,
): string {
  if (/^h[1-6]$/.test(chunk.blockKind)) {
    const trimmed = chunk.text.trimEnd();
    if (
      trimmed.length > 0 &&
      !/[.!?…:;。！？؟۔]["'”’)\]]*$/.test(trimmed)
    ) {
      return `${trimmed}.`;
    }
  }
  return chunk.text;
}

export function clampWebSpeechRate(rate: number): number {
  if (!Number.isFinite(rate)) {
    return 1.0;
  }
  const bounded = Math.min(2.5, Math.max(0.5, rate));
  return Number(bounded.toFixed(3));
}

export function clampWebSpeechPitch(pitchSemitones: number): number {
  if (!Number.isFinite(pitchSemitones)) {
    return 1.0;
  }
  const rawPitch = 1.0 + pitchSemitones * 0.05;
  const bounded = Math.min(2.0, Math.max(0.5, rawPitch));
  return Number(bounded.toFixed(3));
}

function getDefaultSpeechSynthesis(): SpeechSynthesisLike | undefined {
  if (typeof window !== 'undefined' && window.speechSynthesis) {
    return window.speechSynthesis as unknown as SpeechSynthesisLike;
  }
  if (
    typeof globalThis !== 'undefined' &&
    'speechSynthesis' in globalThis &&
    (globalThis as { speechSynthesis?: SpeechSynthesisLike }).speechSynthesis
  ) {
    return (globalThis as { speechSynthesis?: SpeechSynthesisLike })
      .speechSynthesis;
  }
  return undefined;
}

function defaultCreateUtterance(text: string): SpeechSynthesisUtteranceLike {
  if (typeof SpeechSynthesisUtterance === 'undefined') {
    throw new Error(
      'SpeechSynthesisUtterance is unavailable in this environment.',
    );
  }
  return new SpeechSynthesisUtterance(
    text,
  ) as unknown as SpeechSynthesisUtteranceLike;
}

export class WebSpeechDriver implements WebSpeechDriverLike {
  private readonly injectedSynth?: SpeechSynthesisLike;
  private readonly createUtterance: (text: string) => SpeechSynthesisUtteranceLike;
  private readonly voicesWaitTimeoutMs: number;
  private readonly watchdogMsOverride?: number;

  private activeCancel: ((aborted: boolean) => void) | null = null;

  constructor(options: WebSpeechDriverOptions = {}) {
    this.injectedSynth = options.speechSynthesis;
    this.createUtterance = options.createUtterance ?? defaultCreateUtterance;
    this.voicesWaitTimeoutMs =
      options.voicesWaitTimeoutMs ?? DEFAULT_VOICES_WAIT_MS;
    this.watchdogMsOverride = options.watchdogMs;
  }

  private getSynth(): SpeechSynthesisLike | undefined {
    return this.injectedSynth ?? getDefaultSpeechSynthesis();
  }

  private mapVoices(rawVoices: SpeechSynthesisVoiceLike[]): VoiceInfo[] {
    const seen = new Set<string>();
    const out: VoiceInfo[] = [];
    for (const v of rawVoices) {
      if (!v || typeof v.name !== 'string' || !v.name.trim()) {
        continue;
      }
      const id = (v.voiceURI || v.name).trim();
      if (!id || seen.has(id)) {
        continue;
      }
      seen.add(id);
      const rawLang = typeof v.lang === 'string' ? v.lang.trim() : '';
      const lang = normalizeBcp47(rawLang) || rawLang || 'en-US';
      out.push({
        id,
        name: v.name.trim(),
        lang,
        engine: 'web-speech',
        qualityScore: v.localService === false ? 70 : 60,
        supportsSsmlProsody: false,
        supportsSsmlEmphasis: false,
      });
    }
    return out;
  }

  async listVoices(): Promise<VoiceInfo[]> {
    const synth = this.getSynth();
    if (!synth || typeof synth.getVoices !== 'function') {
      return [];
    }

    const initial = synth.getVoices();
    if (Array.isArray(initial) && initial.length > 0) {
      return this.mapVoices(initial);
    }

    const waitMs = Math.max(0, this.voicesWaitTimeoutMs);
    if (waitMs === 0) {
      return [];
    }

    const raw = await new Promise<SpeechSynthesisVoiceLike[]>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const prevOnVoicesChanged = synth.onvoiceschanged;
      let fallbackHandler: (() => void) | null = null;

      const finish = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        if (timer !== null) {
          clearTimeout(timer);
        }
        if (typeof synth.removeEventListener === 'function') {
          synth.removeEventListener('voiceschanged', onVoicesChanged);
        }
        if (fallbackHandler && synth.onvoiceschanged === fallbackHandler) {
          synth.onvoiceschanged = prevOnVoicesChanged ?? null;
        }
        try {
          const voices = synth.getVoices();
          resolve(Array.isArray(voices) ? voices : []);
        } catch {
          resolve([]);
        }
      };

      const onVoicesChanged = (): void => {
        try {
          const current = synth.getVoices();
          if (Array.isArray(current) && current.length > 0) {
            finish();
          }
        } catch {
          finish();
        }
      };

      if (typeof synth.addEventListener === 'function') {
        synth.addEventListener('voiceschanged', onVoicesChanged);
      } else {
        fallbackHandler = () => {
          prevOnVoicesChanged?.();
          onVoicesChanged();
        };
        synth.onvoiceschanged = fallbackHandler;
      }

      timer = setTimeout(finish, waitMs);
    });

    return this.mapVoices(raw);
  }

  async speak(
    chunk: SpeechChunk,
    voice: VoiceInfo | null,
    lang: string,
    userSpeed: number,
    signal?: AbortSignal,
  ): Promise<PlaybackResult> {
    if (signal?.aborted) {
      return { completed: false, aborted: true, paused: false };
    }

    const synth = this.getSynth();
    if (!synth || typeof synth.speak !== 'function') {
      throw new Error(
        'Built-in Web Speech (speechSynthesis) is unavailable in this environment.',
      );
    }

    if (this.activeCancel) {
      this.activeCancel(true);
    } else if (synth.speaking || synth.pending) {
      try {
        synth.cancel();
      } catch {
        // Ignore cancel error
      }
    }

    const rate = clampWebSpeechRate(userSpeed * chunk.prosody.rateMultiplier);
    const pitch = clampWebSpeechPitch(chunk.prosody.pitchSemitones);

    const utterance = this.createUtterance(formatUtteranceTextForSpeech(chunk));
    utterance.lang = lang || chunk.lang || 'en-US';
    utterance.rate = rate;
    utterance.pitch = pitch;

    if (voice) {
      const nativeVoices =
        typeof synth.getVoices === 'function' ? synth.getVoices() : [];
      const matched = nativeVoices.find(
        (nv) =>
          nv.voiceURI === voice.id ||
          nv.name === voice.name ||
          nv.name === voice.id,
      );
      if (matched) {
        utterance.voice = matched;
      }
    }

    const watchdogMs =
      this.watchdogMsOverride ??
      Math.max(
        MIN_WATCHDOG_MS,
        Math.round((chunk.estimatedDurationMs / rate) * 3) + 5_000,
      );

    return new Promise<PlaybackResult>((resolve, reject) => {
      let settled = false;
      let abortedByUs = false;
      let watchdogTimer: ReturnType<typeof setTimeout> | null = null;

      const cleanup = (): void => {
        if (watchdogTimer !== null) {
          clearTimeout(watchdogTimer);
          watchdogTimer = null;
        }
        utterance.onend = null;
        utterance.onerror = null;
        signal?.removeEventListener('abort', onAbort);
        if (this.activeCancel === cancelCurrent) {
          this.activeCancel = null;
        }
      };

      const finish = (result: PlaybackResult): void => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        resolve(result);
      };

      const fail = (err: Error): void => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        reject(err);
      };

      const cancelCurrent = (isAbort: boolean): void => {
        if (settled) {
          return;
        }
        abortedByUs = true;
        try {
          synth.cancel();
        } catch {
          // Ignore cancel error
        }
        finish({
          completed: !isAbort,
          aborted: isAbort,
          paused: false,
        });
      };

      const onAbort = (): void => {
        cancelCurrent(true);
      };

      this.activeCancel = cancelCurrent;

      utterance.onend = () => {
        if (abortedByUs) {
          finish({ completed: false, aborted: true, paused: false });
          return;
        }
        finish({ completed: true, aborted: false, paused: false });
      };

      utterance.onerror = (ev) => {
        const errCode = ev?.error ?? '';
        if (
          abortedByUs ||
          errCode === 'canceled' ||
          errCode === 'interrupted'
        ) {
          finish({ completed: false, aborted: true, paused: false });
          return;
        }
        fail(
          new Error(
            errCode
              ? `Web Speech synthesis error: ${errCode}`
              : ev?.message || 'Web Speech synthesis error',
          ),
        );
      };

      if (signal) {
        if (signal.aborted) {
          cancelCurrent(true);
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      if (watchdogMs > 0) {
        watchdogTimer = setTimeout(() => {
          if (settled) {
            return;
          }
          try {
            synth.cancel();
          } catch {
            // Ignore
          }
          finish({ completed: true, aborted: false, paused: false });
        }, watchdogMs);
      }

      try {
        synth.speak(utterance);
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  pause(): void {
    // Cancel cleanly instead of speechSynthesis.pause() to avoid Chrome deadlocks;
    // HybridTtsEngine re-speaks the interrupted chunk cleanly on resume.
    this.stop();
  }

  stop(): void {
    if (this.activeCancel) {
      this.activeCancel(true);
      return;
    }
    const synth = this.getSynth();
    try {
      synth?.cancel();
    } catch {
      // Ignore
    }
  }
}
