import type {
  PlaybackState,
  ProsodySpec,
  SpeechChunk,
  VoiceInfo,
} from '../shared/types.js';

export interface PlaybackResult {
  completed: boolean;
  aborted: boolean;
  paused: boolean;
}

export interface WebSpeechDriverLike {
  listVoices(): Promise<VoiceInfo[]>;
  speak(
    chunk: SpeechChunk,
    voice: VoiceInfo | null,
    lang: string,
    userSpeed: number,
    signal?: AbortSignal,
  ): Promise<PlaybackResult>;
  pause(): void;
  stop(): void;
}

export type PlaybackStateListener = (state: PlaybackState) => void;

export interface SpeechEngineDependencies {
  webSpeechDriver?: WebSpeechDriverLike;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<boolean>;
  onStateChange?: PlaybackStateListener;
}

export interface LoadDocumentOptions {
  autoPlay?: boolean;
  initialChunkIndex?: number;
  initialSpeed?: number;
}

export type ProsodyForSsml = Pick<ProsodySpec, 'pitchSemitones' | 'emphasis'>;
