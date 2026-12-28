import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import * as pdfjsWorker from 'pdfjs-dist/legacy/build/pdf.worker.mjs';
import {
  extractPdfFromBytes,
  type PdfDocumentProxyLike,
  type PdfGetDocumentDeps,
} from '../extraction/pdf-extractor.js';
import { MAX_PDF_BYTES } from '../shared/constants.js';
import type { RawExtractionPayload } from '../shared/types.js';

interface PdfJsGlobalScope {
  pdfjsWorker?: {
    WorkerMessageHandler?: unknown;
  };
}

/**
 * Registers pdf.js WorkerMessageHandler on globalThis.pdfjsWorker so PDF
 * extraction runs cleanly inside an esbuild IIFE bundle under file:// WKWebView
 * without spawning a cross-origin/file Web Worker.
 */
export function ensurePdfJsWorkerRegistered(): void {
  const g = globalThis as unknown as PdfJsGlobalScope;
  if (!g.pdfjsWorker?.WorkerMessageHandler) {
    g.pdfjsWorker = {
      WorkerMessageHandler: pdfjsWorker.WorkerMessageHandler,
    };
  }
}

export function getDesktopPdfDeps(): PdfGetDocumentDeps {
  ensurePdfJsWorkerRegistered();
  return {
    getDocument: (opts) =>
      pdfjsLib.getDocument(opts) as unknown as {
        promise: Promise<PdfDocumentProxyLike>;
      },
  };
}

export async function extractDesktopPdfFromBytes(
  bytes: Uint8Array,
  title: string,
  url: string,
  deps?: PdfGetDocumentDeps,
): Promise<RawExtractionPayload> {
  if (!bytes || bytes.byteLength === 0) {
    return {
      kind: 'error',
      errorCode: 'PDF_EMPTY',
      url,
      message: 'This PDF file is empty.',
    };
  }

  if (bytes.byteLength > MAX_PDF_BYTES) {
    const limitMb = Math.round(MAX_PDF_BYTES / (1024 * 1024));
    return {
      kind: 'error',
      errorCode: 'PDF_TOO_LARGE',
      url,
      message: `This PDF exceeds the ${limitMb} MB size limit.`,
    };
  }

  try {
    const resolvedDeps = deps ?? getDesktopPdfDeps();
    return await extractPdfFromBytes(bytes.slice(), title, url, resolvedDeps);
  } catch (err) {
    return {
      kind: 'error',
      errorCode: 'PDF_FETCH_FAILED',
      url,
      message:
        err instanceof Error
          ? `Failed to parse PDF: ${err.message}`
          : 'Failed to parse PDF.',
    };
  }
}
