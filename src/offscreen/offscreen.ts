import * as pdfjsLib from '../vendor/pdfjs/pdf.min.mjs';
import {
  extractPdfFromBytes,
  type PdfGetDocumentDeps,
} from '../extraction/pdf-extractor.js';
import { MAX_PDF_BYTES } from '../shared/constants.js';
import type {
  PlaybackState,
  RawExtractionPayload,
  RuntimeMessage,
  VoiceInfo,
} from '../shared/types.js';
import { decodeBase64ToBytes } from '../shared/base64.js';
import { SpeechEngine } from '../tts/speech-engine.js';

export type OffscreenMessage = Extract<RuntimeMessage, { target: 'offscreen' }>;

export type OffscreenResponse =
  | RawExtractionPayload
  | { ok: true; state: PlaybackState }
  | { ok: true; voices: VoiceInfo[] }
  | { ok: false; error: string };

if (typeof chrome !== 'undefined' && chrome.runtime?.getURL) {
  pdfjsLib.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL(
    'vendor/pdfjs/pdf.worker.min.mjs',
  );
}

function broadcastPlaybackState(playback: PlaybackState): void {
  if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) {
    return;
  }
  const eventMsg: RuntimeMessage = {
    target: 'broadcast',
    type: 'EVT_PLAYBACK_STATE',
    playback,
  };
  Promise.resolve(chrome.runtime.sendMessage(eventMsg)).catch(() => {});
}

export interface OffscreenHandlerDeps {
  engine?: SpeechEngine;
  pdfDeps?: PdfGetDocumentDeps;
  fetchImpl?: typeof fetch;
  onPlaybackState?: (state: PlaybackState) => void;
}

export function createOffscreenMessageHandler(
  deps: OffscreenHandlerDeps = {},
): {
  engine: SpeechEngine;
  handleMessage: (msg: OffscreenMessage) => Promise<OffscreenResponse>;
} {
  const onPlaybackState = deps.onPlaybackState ?? broadcastPlaybackState;
  const engine =
    deps.engine ??
    new SpeechEngine({
      onStateChange: onPlaybackState,
    });
  if (deps.engine && deps.onPlaybackState) {
    engine.subscribe(deps.onPlaybackState);
  }

  const pdfDeps: PdfGetDocumentDeps = deps.pdfDeps ?? {
    getDocument: pdfjsLib.getDocument,
  };
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;

  const handleMessage = async (
    msg: OffscreenMessage,
  ): Promise<OffscreenResponse> => {
    switch (msg.type) {
      case 'OFFSCREEN_PARSE_PDF': {
        let bytes: Uint8Array;
        try {
          bytes = decodeBase64ToBytes(msg.base64);
        } catch (err) {
          return {
            kind: 'error',
            errorCode: 'PDF_FETCH_FAILED',
            url: msg.url,
            message:
              err instanceof Error
                ? `Invalid PDF payload: ${err.message}`
                : 'Invalid PDF payload.',
          };
        }
        if (bytes.byteLength > MAX_PDF_BYTES) {
          return {
            kind: 'error',
            errorCode: 'PDF_TOO_LARGE',
            url: msg.url,
            message: `This PDF exceeds the ${Math.round(MAX_PDF_BYTES / (1024 * 1024))} MB size limit.`,
          };
        }
        try {
          return await extractPdfFromBytes(bytes, msg.title, msg.url, pdfDeps);
        } catch (err) {
          return {
            kind: 'error',
            errorCode: 'PDF_FETCH_FAILED',
            url: msg.url,
            message:
              err instanceof Error
                ? `Failed to parse PDF: ${err.message}`
                : 'Failed to parse PDF.',
          };
        }
      }

      case 'OFFSCREEN_FETCH_PARSE_PDF': {
        const isFileUrl = msg.url.startsWith('file://');
        let res: Response;
        try {
          res = await fetchImpl(msg.url);
        } catch (err) {
          if (isFileUrl) {
            return {
              kind: 'error',
              errorCode: 'FILE_ACCESS_REQUIRED',
              url: msg.url,
              message:
                'Chrome blocked access to this local file:// PDF. Enable "Allow access to file URLs" in extension details or drag and drop the PDF into the Side Panel.',
            };
          }
          return {
            kind: 'error',
            errorCode: 'PDF_FETCH_FAILED',
            url: msg.url,
            message:
              err instanceof Error
                ? `Failed to fetch PDF: ${err.message}`
                : 'Failed to fetch PDF.',
          };
        }

        if (!res.ok) {
          if (isFileUrl) {
            return {
              kind: 'error',
              errorCode: 'FILE_ACCESS_REQUIRED',
              url: msg.url,
              message:
                'Chrome blocked access to this local file:// PDF. Enable "Allow access to file URLs" in extension details or drag and drop the PDF into the Side Panel.',
            };
          }
          return {
            kind: 'error',
            errorCode: 'PDF_FETCH_FAILED',
            url: msg.url,
            message: `Failed to fetch PDF (HTTP ${res.status}).`,
          };
        }

        let buf: ArrayBuffer;
        try {
          buf = await res.arrayBuffer();
        } catch (err) {
          if (isFileUrl) {
            return {
              kind: 'error',
              errorCode: 'FILE_ACCESS_REQUIRED',
              url: msg.url,
              message:
                'Unable to read local file:// PDF bytes. Enable "Allow access to file URLs" or drag and drop the PDF into the Side Panel.',
            };
          }
          return {
            kind: 'error',
            errorCode: 'PDF_FETCH_FAILED',
            url: msg.url,
            message:
              err instanceof Error
                ? `Failed to read PDF bytes: ${err.message}`
                : 'Failed to read PDF bytes.',
          };
        }

        const bytes = new Uint8Array(buf);
        if (bytes.byteLength > MAX_PDF_BYTES) {
          return {
            kind: 'error',
            errorCode: 'PDF_TOO_LARGE',
            url: msg.url,
            message: `This PDF exceeds the ${Math.round(MAX_PDF_BYTES / (1024 * 1024))} MB size limit.`,
          };
        }

        try {
          return await extractPdfFromBytes(bytes, msg.title, msg.url, pdfDeps);
        } catch (err) {
          return {
            kind: 'error',
            errorCode: 'PDF_FETCH_FAILED',
            url: msg.url,
            message:
              err instanceof Error
                ? `Failed to parse PDF: ${err.message}`
                : 'Failed to parse PDF.',
          };
        }
      }

      case 'OFFSCREEN_LOAD_DOC': {
        const state = engine.loadDocument(msg.document, msg.settings, {
          autoPlay: msg.autoPlay,
          initialChunkIndex: msg.initialChunkIndex,
          initialSpeed: msg.initialSpeed,
        });
        return { ok: true, state };
      }

      case 'OFFSCREEN_PLAY': {
        await engine.play(msg.fromChunkIndex);
        return { ok: true, state: engine.getState() };
      }

      case 'OFFSCREEN_PAUSE': {
        engine.pause();
        return { ok: true, state: engine.getState() };
      }

      case 'OFFSCREEN_RESUME': {
        await engine.resume();
        return { ok: true, state: engine.getState() };
      }

      case 'OFFSCREEN_STOP': {
        engine.stop();
        return { ok: true, state: engine.getState() };
      }

      case 'OFFSCREEN_SEEK_CHUNK': {
        await engine.seekChunk(msg.chunkIndex, msg.autoPlay);
        return { ok: true, state: engine.getState() };
      }

      case 'OFFSCREEN_SET_SPEED': {
        const state = engine.setSpeed(msg.speed);
        return { ok: true, state };
      }

      case 'OFFSCREEN_UPDATE_SETTINGS': {
        const state = engine.updateSettings(msg.settings);
        return { ok: true, state };
      }

      case 'OFFSCREEN_GET_STATE': {
        return { ok: true, state: engine.getState() };
      }

      case 'OFFSCREEN_LIST_VOICES': {
        const voices = await engine.listVoices();
        return { ok: true, voices };
      }

      default:
        return {
          ok: false,
          error: `Unsupported offscreen message: ${String((msg as { type?: unknown }).type)}`,
        };
    }
  };

  return { engine, handleMessage };
}

const offscreenHost = createOffscreenMessageHandler();

if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage) {
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (
      !message ||
      typeof message !== 'object' ||
      (message as { target?: unknown }).target !== 'offscreen'
    ) {
      return false;
    }

    void offscreenHost
      .handleMessage(message as OffscreenMessage)
      .then((res) => sendResponse(res))
      .catch((err) => {
        sendResponse({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    return true;
  });
}
