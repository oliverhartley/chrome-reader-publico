declare module '*/vendor/pdfjs/pdf.min.mjs' {
  export const GlobalWorkerOptions: {
    workerSrc: string;
    workerPort?: Worker | null;
  };

  export function getDocument(opts: {
    data: Uint8Array;
    disableFontFace?: boolean;
    isEvalSupported?: boolean;
    verbosity?: number;
  }): {
    promise: Promise<
      import('../extraction/pdf-extractor.js').PdfDocumentProxyLike
    >;
  };
}
