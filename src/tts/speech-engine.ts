import {
  DEFAULT_SETTINGS,
  DEFAULT_SPEED,
  clampSpeed,
} from '../shared/constants.js';
import { normalizeSettings } from '../shared/storage.js';
import type {
  DocumentModel,
  ExtensionSettings,
  PlaybackState,
  SpeechChunk,
  VoiceInfo,
} from '../shared/types.js';
import { resolveVoiceForLanguage } from '../language/voice-mapper.js';
import type {
  LoadDocumentOptions,
  PlaybackStateListener,
  SpeechEngineDependencies,
  WebSpeechDriverLike,
} from './tts-types.js';
import { WebSpeechDriver } from './web-speech-driver.js';

function defaultAbortableSleep(
  ms: number,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) {
    return Promise.resolve(false);
  }
  if (ms <= 0) {
    return Promise.resolve(true);
  }
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function isAbortLikeError(err: unknown): boolean {
  if (!err || typeof err !== 'object') {
    return false;
  }
  return (err as { name?: unknown }).name === 'AbortError';
}

function formatErrorBrief(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }
  return String(err);
}

function serializeVoicePreferences(prefs: Record<string, string>): string {
  return JSON.stringify(
    Object.entries(prefs).sort(([a], [b]) => a.localeCompare(b)),
  );
}

export class SpeechEngine {
  private readonly webSpeechDriver: WebSpeechDriverLike;
  private readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<boolean>;

  private readonly listeners = new Set<PlaybackStateListener>();
  private readonly idleWaiters = new Set<() => void>();

  private doc: DocumentModel | null = null;
  private settings: ExtensionSettings = {
    ...DEFAULT_SETTINGS,
    voicePreferences: {},
  };
  private state: PlaybackState = {
    docId: null,
    status: 'idle',
    activeEngine: 'web-speech',
    currentChunkIndex: 0,
    totalChunks: 0,
    currentBlockId: null,
    currentChunkLang: null,
    currentVoiceId: null,
    speed: DEFAULT_SPEED,
    progressPercent: 0,
    elapsedMs: 0,
    remainingMs: 0,
    errorMessage: null,
  };

  private playbackRunId = 0;
  private phaseController: AbortController | null = null;
  private sessionController: AbortController | null = null;
  private inPostPause = false;
  private pausedDuringPostGap = false;
  private webVoicesCache: VoiceInfo[] | null = null;

  constructor(deps: SpeechEngineDependencies = {}) {
    this.webSpeechDriver = deps.webSpeechDriver ?? new WebSpeechDriver();
    this.sleepFn = deps.sleep ?? defaultAbortableSleep;

    if (deps.onStateChange) {
      this.listeners.add(deps.onStateChange);
    }
  }

  subscribe(listener: PlaybackStateListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getState(): PlaybackState {
    return { ...this.state };
  }

  getDocument(): DocumentModel | null {
    return this.doc;
  }

  waitForIdle(): Promise<void> {
    if (this.state.status !== 'playing' && this.state.status !== 'loading') {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.idleWaiters.add(resolve);
    });
  }

  loadDocument(
    doc: DocumentModel,
    settings: ExtensionSettings,
    options: LoadDocumentOptions = {},
  ): PlaybackState {
    this.cancelAllActiveRuns(true);
    this.pausedDuringPostGap = false;

    this.settings = normalizeSettings(settings);
    this.doc = doc;

    const totalChunks = doc.chunks.length;
    const rawInitialIndex = options.initialChunkIndex ?? 0;
    const clampedIndex =
      totalChunks > 0
        ? Math.max(0, Math.min(totalChunks - 1, Math.floor(rawInitialIndex)))
        : 0;
    const initialSpeed = clampSpeed(
      options.initialSpeed ?? this.settings.playbackSpeed,
    );

    this.state = {
      docId: doc.docId,
      status: 'idle',
      activeEngine: 'web-speech',
      currentChunkIndex: clampedIndex,
      totalChunks,
      currentBlockId: doc.chunks[clampedIndex]?.blockId ?? null,
      currentChunkLang: doc.chunks[clampedIndex]?.lang ?? null,
      currentVoiceId: null,
      speed: initialSpeed,
      progressPercent: 0,
      elapsedMs: 0,
      remainingMs: 0,
      errorMessage: null,
    };

    this.recomputeTimingAndProgress();
    this.emitState();

    if (options.autoPlay && totalChunks > 0) {
      void this.play(clampedIndex);
    }

    return this.getState();
  }

  async play(fromChunkIndex?: number): Promise<void> {
    if (!this.doc || this.doc.chunks.length === 0) {
      return;
    }

    const totalChunks = this.doc.chunks.length;
    let startIndex: number;
    if (typeof fromChunkIndex === 'number' && Number.isFinite(fromChunkIndex)) {
      startIndex = Math.max(
        0,
        Math.min(totalChunks - 1, Math.floor(fromChunkIndex)),
      );
    } else if (this.state.status === 'completed') {
      startIndex = 0;
    } else {
      startIndex = Math.max(
        0,
        Math.min(totalChunks - 1, this.state.currentChunkIndex),
      );
    }

    this.cancelAllActiveRuns(true);
    this.pausedDuringPostGap = false;

    const runId = this.playbackRunId;
    this.phaseController = new AbortController();
    this.sessionController = new AbortController();

    const initialChunk = this.doc.chunks[startIndex];
    this.state.currentChunkIndex = startIndex;
    this.state.currentBlockId = initialChunk.blockId;
    this.state.currentChunkLang = initialChunk.lang;
    this.state.activeEngine = 'web-speech';
    this.state.status = 'playing';
    this.state.errorMessage = null;
    this.recomputeTimingAndProgress();
    this.emitState();

    void this.runPlaybackLoop(runId, startIndex);
  }

  pause(): void {
    if (this.state.status !== 'playing' && this.state.status !== 'loading') {
      return;
    }

    this.playbackRunId += 1;
    if (this.inPostPause) {
      this.pausedDuringPostGap = true;
    }
    this.state.status = 'paused';
    this.phaseController?.abort();
    this.phaseController = null;
    this.sessionController?.abort();
    this.sessionController = null;
    this.webSpeechDriver.stop();

    this.recomputeTimingAndProgress();
    this.emitState();
  }

  async resume(): Promise<void> {
    if (
      this.state.status !== 'paused' ||
      !this.doc ||
      this.doc.chunks.length === 0
    ) {
      return;
    }

    const totalChunks = this.doc.chunks.length;
    if (this.pausedDuringPostGap) {
      this.pausedDuringPostGap = false;
      const nextIdx = this.state.currentChunkIndex + 1;
      if (nextIdx >= totalChunks) {
        this.completePlayback();
        return;
      }
      await this.play(nextIdx);
      return;
    }

    await this.play(this.state.currentChunkIndex);
  }

  stop(): void {
    this.cancelAllActiveRuns(true);
    this.pausedDuringPostGap = false;

    const firstChunk = this.doc?.chunks[0];
    this.state.status = 'stopped';
    this.state.currentChunkIndex = 0;
    this.state.currentBlockId = firstChunk?.blockId ?? null;
    this.state.currentChunkLang = firstChunk?.lang ?? null;
    this.state.currentVoiceId = null;
    this.state.activeEngine = 'web-speech';
    this.state.errorMessage = null;
    this.recomputeTimingAndProgress();
    this.emitState();
  }

  async seekChunk(index: number, autoPlay?: boolean): Promise<void> {
    if (!this.doc || this.doc.chunks.length === 0) {
      return;
    }

    const totalChunks = this.doc.chunks.length;
    const targetIndex = Math.max(
      0,
      Math.min(totalChunks - 1, Math.floor(index)),
    );
    const shouldPlay =
      autoPlay ??
      (this.state.status === 'playing' || this.state.status === 'loading');

    this.cancelAllActiveRuns(true);
    this.pausedDuringPostGap = false;

    if (shouldPlay) {
      await this.play(targetIndex);
      return;
    }

    const targetChunk = this.doc.chunks[targetIndex];
    this.state.currentChunkIndex = targetIndex;
    this.state.currentBlockId = targetChunk.blockId;
    this.state.currentChunkLang = targetChunk.lang;
    this.state.errorMessage = null;
    if (this.state.status === 'completed' || this.state.status === 'error') {
      this.state.status = 'stopped';
    }
    this.recomputeTimingAndProgress();
    this.emitState();
  }

  async nextSentence(): Promise<void> {
    if (!this.doc || this.doc.chunks.length === 0) {
      return;
    }
    if (this.state.currentChunkIndex >= this.doc.chunks.length - 1) {
      return;
    }
    await this.seekChunk(this.state.currentChunkIndex + 1);
  }

  async prevSentence(): Promise<void> {
    if (!this.doc || this.doc.chunks.length === 0) {
      return;
    }
    const target = Math.max(0, this.state.currentChunkIndex - 1);
    await this.seekChunk(target);
  }

  async nextParagraph(): Promise<void> {
    if (!this.doc || this.doc.chunks.length === 0) {
      return;
    }
    const currentChunk = this.doc.chunks[this.state.currentChunkIndex];
    if (!currentChunk) {
      return;
    }
    const nextPara = this.doc.chunks.find(
      (c) => c.blockIndex > currentChunk.blockIndex,
    );
    if (!nextPara) {
      return;
    }
    await this.seekChunk(nextPara.index);
  }

  async prevParagraph(): Promise<void> {
    if (!this.doc || this.doc.chunks.length === 0) {
      return;
    }
    const currentChunk = this.doc.chunks[this.state.currentChunkIndex];
    if (!currentChunk) {
      return;
    }
    const targetBlockIndex = Math.max(0, currentChunk.blockIndex - 1);
    const targetChunk = this.doc.chunks.find(
      (c) => c.blockIndex === targetBlockIndex,
    );
    await this.seekChunk(targetChunk ? targetChunk.index : 0);
  }

  async jumpToBlock(blockId: string, autoPlay?: boolean): Promise<void> {
    if (!this.doc || this.doc.chunks.length === 0) {
      return;
    }
    const targetChunk = this.doc.chunks.find((c) => c.blockId === blockId);
    if (!targetChunk) {
      return;
    }
    await this.seekChunk(targetChunk.index, autoPlay);
  }

  setSpeed(speed: number): PlaybackState {
    const clamped = clampSpeed(speed);
    this.state.speed = clamped;
    this.recomputeTimingAndProgress();
    this.emitState();
    return this.getState();
  }

  updateSettings(newSettings: ExtensionSettings): PlaybackState {
    const prev = this.settings;
    const next = normalizeSettings(newSettings);
    this.settings = next;

    const voicePrefsChanged =
      serializeVoicePreferences(next.voicePreferences) !==
      serializeVoicePreferences(prev.voicePreferences);

    if (voicePrefsChanged) {
      if (this.state.status === 'paused') {
        this.webSpeechDriver.stop();
        this.sessionController?.abort();
        this.sessionController = null;
        this.pausedDuringPostGap = false;
        this.state.currentVoiceId = null;
      } else if (
        this.state.status !== 'playing' &&
        this.state.status !== 'loading'
      ) {
        this.state.currentVoiceId = null;
      }
    }

    if (next.playbackSpeed !== prev.playbackSpeed) {
      this.state.speed = clampSpeed(next.playbackSpeed);
    }

    this.recomputeTimingAndProgress();
    this.emitState();
    return this.getState();
  }

  async listVoices(): Promise<VoiceInfo[]> {
    const voices = await this.webSpeechDriver.listVoices();
    this.webVoicesCache = voices;
    return voices;
  }

  private cancelAllActiveRuns(abortAudioSession: boolean): void {
    this.playbackRunId += 1;
    this.inPostPause = false;
    this.phaseController?.abort();
    this.phaseController = null;
    if (abortAudioSession) {
      this.sessionController?.abort();
      this.sessionController = null;
      this.webSpeechDriver.stop();
    }
  }

  private async ensureWebVoices(): Promise<VoiceInfo[]> {
    if (this.webVoicesCache && this.webVoicesCache.length > 0) {
      return this.webVoicesCache;
    }
    try {
      const voices = await this.webSpeechDriver.listVoices();
      this.webVoicesCache = voices;
      return voices;
    } catch {
      return [];
    }
  }

  private async runPlaybackLoop(
    runId: number,
    startIndex: number,
  ): Promise<void> {
    if (!this.doc) {
      return;
    }

    let idx = startIndex;
    while (runId === this.playbackRunId && idx < this.doc.chunks.length) {
      const chunk = this.doc.chunks[idx];
      this.state.currentChunkIndex = idx;
      this.state.currentBlockId = chunk.blockId;
      this.state.currentChunkLang = chunk.lang;
      this.pausedDuringPostGap = false;
      this.recomputeTimingAndProgress();

      const phaseSignal = this.phaseController?.signal;
      const sessionSignal = this.sessionController?.signal;
      if (
        !phaseSignal ||
        !sessionSignal ||
        phaseSignal.aborted ||
        sessionSignal.aborted
      ) {
        return;
      }

      // 1. Pre-chunk pause
      const prePauseMs = Math.round(
        chunk.prosody.pauseBeforeMs / this.state.speed,
      );
      if (prePauseMs > 0) {
        this.state.status = 'playing';
        this.emitState();
        const slept = await this.sleepFn(prePauseMs, phaseSignal);
        if (!slept || runId !== this.playbackRunId) {
          return;
        }
      }

      // 2. Speak chunk via built-in Web Speech API
      const outcome = await this.speakChunk(
        runId,
        chunk,
        phaseSignal,
        sessionSignal,
      );
      if (outcome !== 'completed' || runId !== this.playbackRunId) {
        return;
      }

      // 3. Post-chunk pause
      const postPauseMs = Math.round(
        chunk.prosody.pauseAfterMs / this.state.speed,
      );
      if (postPauseMs > 0) {
        this.inPostPause = true;
        try {
          const slept = await this.sleepFn(postPauseMs, phaseSignal);
          if (!slept || runId !== this.playbackRunId) {
            return;
          }
        } finally {
          this.inPostPause = false;
        }
      }

      idx += 1;
    }

    if (runId === this.playbackRunId) {
      this.completePlayback();
    }
  }

  private async speakChunk(
    runId: number,
    chunk: SpeechChunk,
    phaseSignal: AbortSignal,
    sessionSignal: AbortSignal,
  ): Promise<'completed' | 'aborted' | 'error'> {
    const webVoices = await this.ensureWebVoices();
    if (runId !== this.playbackRunId || phaseSignal.aborted) {
      return 'aborted';
    }

    const resolved = resolveVoiceForLanguage(
      chunk.lang,
      webVoices,
      this.settings.voicePreferences,
      { activeEngine: 'web-speech' },
    );

    this.state.activeEngine = 'web-speech';
    this.state.currentChunkLang = resolved.lang;
    this.state.currentVoiceId = resolved.voiceId;
    this.state.status = 'playing';
    this.recomputeTimingAndProgress();
    this.emitState();

    try {
      const result = await this.webSpeechDriver.speak(
        chunk,
        resolved.voice,
        resolved.lang,
        this.state.speed,
        sessionSignal,
      );
      if (runId !== this.playbackRunId || !result.completed) {
        return 'aborted';
      }
      return 'completed';
    } catch (err) {
      if (runId !== this.playbackRunId || isAbortLikeError(err)) {
        return 'aborted';
      }
      this.failPlayback(formatErrorBrief(err));
      return 'error';
    }
  }

  private completePlayback(): void {
    if (!this.doc) {
      return;
    }
    this.phaseController = null;
    this.sessionController = null;
    this.pausedDuringPostGap = false;

    const lastIdx = Math.max(0, this.doc.chunks.length - 1);
    const lastChunk = this.doc.chunks[lastIdx];
    this.state.status = 'completed';
    this.state.currentChunkIndex = lastIdx;
    this.state.currentBlockId = lastChunk?.blockId ?? null;
    this.state.currentChunkLang = lastChunk?.lang ?? null;
    this.recomputeTimingAndProgress();
    this.emitState();
  }

  private failPlayback(message: string): void {
    this.cancelAllActiveRuns(true);
    this.pausedDuringPostGap = false;
    this.state.status = 'error';
    this.state.errorMessage = message;
    this.recomputeTimingAndProgress();
    this.emitState();
  }

  private recomputeTimingAndProgress(): void {
    if (!this.doc || this.doc.chunks.length === 0) {
      this.state.totalChunks = 0;
      this.state.progressPercent = 0;
      this.state.elapsedMs = 0;
      this.state.remainingMs = 0;
      return;
    }

    const chunks = this.doc.chunks;
    const totalChunks = chunks.length;
    const idx = Math.max(
      0,
      Math.min(totalChunks - 1, this.state.currentChunkIndex),
    );
    const speed = this.state.speed || DEFAULT_SPEED;
    const isCompleted = this.state.status === 'completed';

    let elapsedAt1x = 0;
    let remainingAt1x = 0;
    for (let i = 0; i < totalChunks; i += 1) {
      const dur = chunks[i].estimatedDurationMs;
      if (isCompleted || i < idx) {
        elapsedAt1x += dur;
      } else {
        remainingAt1x += dur;
      }
    }

    this.state.totalChunks = totalChunks;
    this.state.elapsedMs = Math.round(elapsedAt1x / speed);
    this.state.remainingMs = isCompleted ? 0 : Math.round(remainingAt1x / speed);
    this.state.progressPercent = Math.round(
      ((idx + (isCompleted ? 1 : 0)) / totalChunks) * 100,
    );
  }

  private emitState(): void {
    const snapshot = this.getState();
    for (const listener of this.listeners) {
      try {
        listener(snapshot);
      } catch {
        // Ignore listener errors so engine continues smoothly
      }
    }
    if (this.state.status !== 'playing' && this.state.status !== 'loading') {
      for (const resolve of [...this.idleWaiters]) {
        this.idleWaiters.delete(resolve);
        resolve();
      }
    }
  }
}
