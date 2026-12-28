import type { SpeechChunk, VoiceInfo } from '../shared/types.js';
import type { PlaybackResult, WebSpeechDriverLike } from '../tts/tts-types.js';
import {
  WebSpeechDriver,
  clampWebSpeechPitch,
  clampWebSpeechRate,
  formatUtteranceTextForSpeech,
} from '../tts/web-speech-driver.js';
import type { DesktopBridge } from './native-bridge.js';

const MIN_WATCHDOG_MS = 15_000;

export interface NativeSpeechStartEvent {
  utteranceId: string;
  chunk: SpeechChunk;
  lang: string;
  voiceId: string | null;
}

export interface NativeSpeechEndEvent {
  utteranceId: string;
  chunk: SpeechChunk;
  result: PlaybackResult;
}

export interface NativeSpeechErrorEvent {
  utteranceId: string;
  chunk: SpeechChunk;
  error: Error;
}

export interface NativeMacSpeechDriverOptions {
  bridge: DesktopBridge;
  fallbackDriver?: WebSpeechDriverLike;
  watchdogMs?: number;
  onStart?: (event: NativeSpeechStartEvent) => void;
  onEnd?: (event: NativeSpeechEndEvent) => void;
  onError?: (event: NativeSpeechErrorEvent) => void;
}

/**
 * Desktop speech driver implementing WebSpeechDriverLike.
 * Uses native macOS AVSpeechSynthesizer over DesktopBridge inside Chrome Reader.app,
 * and falls back cleanly to browser WebSpeechDriver when running outside the macOS host.
 */
export class NativeMacSpeechDriver implements WebSpeechDriverLike {
  private readonly bridge: DesktopBridge;
  private readonly fallbackDriver: WebSpeechDriverLike;
  private readonly watchdogMsOverride?: number;
  private readonly onStart?: (event: NativeSpeechStartEvent) => void;
  private readonly onEnd?: (event: NativeSpeechEndEvent) => void;
  private readonly onError?: (event: NativeSpeechErrorEvent) => void;

  private nextUtteranceSeq = 1;
  private activeCancel: ((abortSignal?: boolean) => void) | null = null;
  private usingFallbackSpeech = false;

  constructor(options: NativeMacSpeechDriverOptions) {
    this.bridge = options.bridge;
    this.fallbackDriver = options.fallbackDriver ?? new WebSpeechDriver();
    this.watchdogMsOverride = options.watchdogMs;
    this.onStart = options.onStart;
    this.onEnd = options.onEnd;
    this.onError = options.onError;
  }

  async listVoices(): Promise<VoiceInfo[]> {
    if (this.bridge.mode === 'macos-native') {
      try {
        const nativeVoices = await this.bridge.listVoices();
        if (nativeVoices.length > 0) {
          return nativeVoices;
        }
      } catch {
        // Fall through to browser WebSpeechDriver
      }
    }
    try {
      return await this.fallbackDriver.listVoices();
    } catch {
      return [];
    }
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

    if (this.bridge.mode !== 'macos-native' || this.usingFallbackSpeech) {
      return this.speakViaFallback(chunk, voice, lang, userSpeed, signal);
    }

    if (this.activeCancel) {
      this.activeCancel(true);
    }

    const utteranceId = `utt_${this.nextUtteranceSeq++}`;
    const targetLang = lang || chunk.lang || 'en-US';
    const text = formatUtteranceTextForSpeech(chunk);
    const rate = clampWebSpeechRate(userSpeed * chunk.prosody.rateMultiplier);
    const pitch = clampWebSpeechPitch(chunk.prosody.pitchSemitones);

    const watchdogMs =
      this.watchdogMsOverride ??
      Math.max(
        MIN_WATCHDOG_MS,
        Math.round((chunk.estimatedDurationMs / Math.max(0.5, rate)) * 3) + 5_000,
      );

    return new Promise<PlaybackResult>((resolve, reject) => {
      let settled = false;
      let startedEmitted = false;
      let watchdogTimer: ReturnType<typeof setTimeout> | null = null;
      let unsubscribe: (() => void) | null = null;

      const cleanup = (): void => {
        if (watchdogTimer !== null) {
          clearTimeout(watchdogTimer);
          watchdogTimer = null;
        }
        if (unsubscribe) {
          unsubscribe();
          unsubscribe = null;
        }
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
        try {
          this.onEnd?.({ utteranceId, chunk, result });
        } catch {
          // Ignore callback error
        }
        resolve(result);
      };

      const fail = (err: Error): void => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        try {
          this.onError?.({ utteranceId, chunk, error: err });
        } catch {
          // Ignore callback error
        }
        reject(err);
      };

      const cancelCurrent = (sendStop = true): void => {
        if (settled) {
          return;
        }
        if (sendStop) {
          void this.bridge.stopSpeech().catch(() => {});
        }
        finish({ completed: false, aborted: true, paused: false });
      };

      const onAbort = (): void => {
        cancelCurrent(true);
      };

      this.activeCancel = cancelCurrent;

      unsubscribe = this.bridge.subscribe((ev) => {
        if (settled) {
          return;
        }
        if (
          ev.type !== 'speech:start' &&
          ev.type !== 'speech:end' &&
          ev.type !== 'speech:cancel' &&
          ev.type !== 'speech:error'
        ) {
          return;
        }
        if (ev.utteranceId !== utteranceId) {
          return;
        }

        if (ev.type === 'speech:start') {
          if (!startedEmitted) {
            startedEmitted = true;
            try {
              this.onStart?.({
                utteranceId,
                chunk,
                lang: targetLang,
                voiceId: voice?.id ?? null,
              });
            } catch {
              // Ignore callback error
            }
          }
          return;
        }

        if (ev.type === 'speech:end') {
          finish({ completed: true, aborted: false, paused: false });
          return;
        }

        if (ev.type === 'speech:cancel') {
          finish({ completed: false, aborted: true, paused: false });
          return;
        }

        if (ev.type === 'speech:error') {
          fail(new Error(ev.message || 'macOS AVSpeechSynthesizer error.'));
        }
      });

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
          void this.bridge.stopSpeech().catch(() => {});
          finish({ completed: true, aborted: false, paused: false });
        }, watchdogMs);
      }

      void this.bridge
        .speak({
          utteranceId,
          text,
          lang: targetLang,
          ...(voice?.id ? { voiceId: voice.id } : {}),
          rate,
          pitch,
        })
        .then(() => {
          if (!settled && !startedEmitted) {
            startedEmitted = true;
            try {
              this.onStart?.({
                utteranceId,
                chunk,
                lang: targetLang,
                voiceId: voice?.id ?? null,
              });
            } catch {
              // Ignore callback error
            }
          }
        })
        .catch((err) => {
          if (settled) {
            return;
          }
          const msg = err instanceof Error ? err.message : String(err);
          if (msg.includes('NATIVE_SPEECH_UNAVAILABLE')) {
            this.usingFallbackSpeech = true;
            cleanup();
            settled = true;
            this.speakViaFallback(chunk, voice, lang, userSpeed, signal).then(
              resolve,
              reject,
            );
            return;
          }
          fail(err instanceof Error ? err : new Error(msg));
        });
    });
  }

  private async speakViaFallback(
    chunk: SpeechChunk,
    voice: VoiceInfo | null,
    lang: string,
    userSpeed: number,
    signal?: AbortSignal,
  ): Promise<PlaybackResult> {
    const utteranceId = `fallback_${this.nextUtteranceSeq++}`;
    const targetLang = lang || chunk.lang || 'en-US';
    try {
      this.onStart?.({
        utteranceId,
        chunk,
        lang: targetLang,
        voiceId: voice?.id ?? null,
      });
    } catch {
      // Ignore callback error
    }

    try {
      const result = await this.fallbackDriver.speak(
        chunk,
        voice,
        targetLang,
        userSpeed,
        signal,
      );
      try {
        this.onEnd?.({ utteranceId, chunk, result });
      } catch {
        // Ignore callback error
      }
      return result;
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      try {
        this.onError?.({ utteranceId, chunk, error });
      } catch {
        // Ignore callback error
      }
      throw error;
    }
  }

  pause(): void {
    this.stop();
  }

  resume(): void {
    // SpeechEngine re-speaks the interrupted chunk cleanly on resume.
  }

  stop(): void {
    if (this.activeCancel) {
      this.activeCancel(true);
    } else if (this.bridge.mode === 'macos-native') {
      void this.bridge.stopSpeech().catch(() => {});
    }
    this.fallbackDriver.stop();
  }
}
