import type { BlockKind, RawBlock, RawExtractionPayload } from '../shared/types.js';
import { assignListIndices, cleanSpokenText } from './noise-filter.js';

export interface PdfTextItemLike {
  str?: string;
  dir?: string;
  transform?: number[];
  width?: number;
  height?: number;
  fontName?: string;
  hasEOL?: boolean;
}

export interface PdfTextStyleLike {
  fontFamily?: string;
  ascent?: number;
  descent?: number;
  vertical?: boolean;
}

export interface PdfTextContentLike {
  items: Array<PdfTextItemLike | { type?: string; id?: string }>;
  styles?: Record<string, PdfTextStyleLike>;
}

export interface PdfPageProxyLike {
  view?: number[];
  rotate?: number;
  getViewport?: (params: { scale: number }) => { width: number; height: number };
  getTextContent: (params?: {
    includeMarkedContent?: boolean;
  }) => Promise<PdfTextContentLike>;
}

export interface PdfDocumentProxyLike {
  numPages: number;
  getPage: (pageNumber: number) => Promise<PdfPageProxyLike>;
  destroy?: () => Promise<void>;
}

export interface PdfGetDocumentDeps {
  getDocument: (opts: {
    data: Uint8Array;
    disableFontFace?: boolean;
    isEvalSupported?: boolean;
    verbosity?: number;
  }) => { promise: Promise<PdfDocumentProxyLike> };
}

type TextOrientation = 'horizontal' | 'rot90' | 'rot270';

interface PageBounds {
  minX: number;
  maxX: number;
  pageWidth: number;
  pageHeight: number;
  minY: number;
  maxY: number;
}

interface PositionedItem {
  str: string;
  x: number;
  y: number;
  width: number;
  fontSize: number;
  isBold: boolean;
  orientation: TextOrientation;
  stepPos: number;
  runStart: number;
  runEnd: number;
}

interface LineSegment {
  pageNumber: number;
  text: string;
  xStart: number;
  xEnd: number;
  y: number;
  orientation: TextOrientation;
  lineStepCoord: number;
  lineStartCoord: number;
  lineEndCoord: number;
  axisWidth: number;
  axisMin: number;
  fontSize: number;
  isBold: boolean;
  endedWithSoftHyphen: boolean;
  bandKind: 'top-margin' | 'body' | 'bottom-margin';
  colIndex?: number;
}

const BOLD_FONT_RE = /(?:bold|black|heavy|demi|semibold|medi)/i;
const PAGE_X_OF_Y_RE = /^Page\s+\d+(?:\s+of\s+\d+)?$/i;
const STANDALONE_DIGITS_RE = /^\d+$/;
const LIST_ITEM_RE = /^(?:([•◦▪▫●○■□\-*])\s+|(\d{1,3}[.)]|[a-z][.)]|[A-Z]\))\s+)/;
const BULLET_GLYPH_PREFIX_RE = /^[•◦▪▫●○■□\-*]\s+/;

function isTextItem(
  item: PdfTextItemLike | { type?: string; id?: string },
): item is PdfTextItemLike {
  return (
    typeof (item as PdfTextItemLike).str === 'string' &&
    Array.isArray((item as PdfTextItemLike).transform)
  );
}

function getPageBounds(
  page: PdfPageProxyLike,
  items: PositionedItem[],
): PageBounds {
  if (Array.isArray(page.view) && page.view.length >= 4) {
    const x0 = page.view[0];
    const y0 = page.view[1];
    const x1 = page.view[2];
    const y1 = page.view[3];
    const w = Math.abs(x1 - x0);
    const h = Math.abs(y1 - y0);
    if (w > 0 && h > 0) {
      return {
        minX: Math.min(x0, x1),
        maxX: Math.max(x0, x1),
        pageWidth: w,
        pageHeight: h,
        minY: Math.min(y0, y1),
        maxY: Math.max(y0, y1),
      };
    }
  }
  if (typeof page.getViewport === 'function') {
    const vp = page.getViewport({ scale: 1.0 });
    if (vp.width > 0 && vp.height > 0) {
      return {
        minX: 0,
        maxX: vp.width,
        pageWidth: vp.width,
        pageHeight: vp.height,
        minY: 0,
        maxY: vp.height,
      };
    }
  }
  const minX = items.length > 0 ? Math.min(...items.map((it) => it.x)) : 0;
  const maxX = items.length > 0 ? Math.max(...items.map((it) => it.x + it.width)) : 612;
  const minY = items.length > 0 ? Math.min(...items.map((it) => it.y)) : 0;
  const maxY = items.length > 0 ? Math.max(...items.map((it) => it.y + it.fontSize)) : 792;
  return {
    minX,
    maxX,
    pageWidth: Math.max(1, maxX - minX) || 612,
    pageHeight: Math.max(1, maxY - minY) || 792,
    minY,
    maxY,
  };
}

function buildLineSegmentsForOrientation(
  pageNumber: number,
  items: PositionedItem[],
  orientation: TextOrientation,
  bounds: PageBounds,
): LineSegment[] {
  if (items.length === 0) {
    return [];
  }

  const pageHeight = Math.max(1, bounds.maxY - bounds.minY);
  const pageWidth = Math.max(1, bounds.maxX - bounds.minX);
  const topMarginThreshold = bounds.maxY - 0.12 * pageHeight;
  const bottomMarginThreshold = bounds.minY + 0.12 * pageHeight;
  const leftMarginThreshold = bounds.minX + 0.12 * pageWidth;
  const rightMarginThreshold = bounds.maxX - 0.12 * pageWidth;

  const axisWidth = orientation === 'horizontal' ? pageWidth : pageHeight;
  const axisMin =
    orientation === 'horizontal'
      ? bounds.minX
      : orientation === 'rot90'
        ? bounds.minY
        : -bounds.maxY;

  const sorted = [...items].sort(
    (a, b) => a.stepPos - b.stepPos || a.runStart - b.runStart,
  );

  // Cluster items into line rows using 0.45 * lineHeight tolerance along cross-line axis
  const rows: PositionedItem[][] = [];
  for (const item of sorted) {
    const lastRow = rows[rows.length - 1];
    if (!lastRow) {
      rows.push([item]);
      continue;
    }
    const rowStep = lastRow[0].stepPos;
    const rowHeight = Math.max(...lastRow.map((r) => r.fontSize), item.fontSize);
    if (Math.abs(item.stepPos - rowStep) <= 0.45 * rowHeight) {
      lastRow.push(item);
    } else {
      rows.push([item]);
    }
  }

  const segments: LineSegment[] = [];

  for (const row of rows) {
    row.sort((a, b) => a.runStart - b.runStart);

    // Split row into segments across wide gutters (> max(8% axis width, 3.5 * fontSize))
    // so left & right columns on the same baseline coordinate remain separate segments
    const splitGroups: PositionedItem[][] = [];
    let currentGroup: PositionedItem[] = [];

    for (const item of row) {
      if (currentGroup.length === 0) {
        currentGroup.push(item);
        continue;
      }
      const prev = currentGroup[currentGroup.length - 1];
      const prevEnd = prev.runEnd;
      const gap = item.runStart - prevEnd;
      const minFont = Math.max(4, Math.min(prev.fontSize, item.fontSize));
      const columnSplitThreshold = Math.max(0.08 * axisWidth, 3.5 * minFont);
      if (gap > columnSplitThreshold) {
        splitGroups.push(currentGroup);
        currentGroup = [item];
      } else {
        currentGroup.push(item);
      }
    }
    if (currentGroup.length > 0) {
      splitGroups.push(currentGroup);
    }

    for (const grp of splitGroups) {
      let text = '';
      let prevEndCoord = Number.NEGATIVE_INFINITY;
      let prevFontSize = grp[0].fontSize;
      let charWeightedFontSum = 0;
      let boldCharCount = 0;
      let totalNonSpaceChars = 0;

      for (let i = 0; i < grp.length; i += 1) {
        const it = grp[i];
        if (i > 0) {
          const gap = it.runStart - prevEndCoord;
          const spaceThreshold = 0.2 * Math.min(prevFontSize, it.fontSize);
          if (
            gap > spaceThreshold &&
            text.length > 0 &&
            !text.endsWith(' ') &&
            !it.str.startsWith(' ')
          ) {
            text += ' ';
          }
        }
        text += it.str;
        prevEndCoord = Math.max(prevEndCoord, it.runEnd);
        prevFontSize = it.fontSize;

        const nonSpace = it.str.replace(/\s+/g, '').length;
        charWeightedFontSum += it.fontSize * Math.max(1, nonSpace);
        totalNonSpaceChars += Math.max(1, nonSpace);
        if (it.isBold) {
          boldCharCount += nonSpace;
        }
      }

      const rawTrimmed = text.replace(/\s+/g, ' ').trim();
      if (!rawTrimmed) {
        continue;
      }

      const endedWithSoftHyphen = /\u00AD$/.test(rawTrimmed);
      const stepAvg = grp.reduce((s, it) => s + it.stepPos, 0) / grp.length;
      const yAvg = grp.reduce((s, it) => s + it.y, 0) / grp.length;
      const xAvg = grp.reduce((s, it) => s + it.x, 0) / grp.length;
      const avgFontSize = charWeightedFontSum / Math.max(1, totalNonSpaceChars);
      const lineStartCoord = grp[0].runStart;
      const lineEndCoord = Math.max(...grp.map((it) => it.runEnd));
      const xStart = grp[0].x;
      const xEnd =
        orientation === 'horizontal'
          ? Math.max(...grp.map((it) => it.x + it.width))
          : xAvg + avgFontSize;
      const isBold = boldCharCount > totalNonSpaceChars * 0.6;

      let bandKind: LineSegment['bandKind'] = 'body';
      if (orientation === 'horizontal') {
        if (yAvg >= topMarginThreshold) {
          bandKind = 'top-margin';
        } else if (yAvg <= bottomMarginThreshold) {
          bandKind = 'bottom-margin';
        }
      } else {
        if (xAvg <= leftMarginThreshold) {
          bandKind = 'top-margin';
        } else if (xAvg >= rightMarginThreshold) {
          bandKind = 'bottom-margin';
        }
      }

      segments.push({
        pageNumber,
        text: rawTrimmed,
        xStart,
        xEnd,
        y: yAvg,
        orientation,
        lineStepCoord: stepAvg,
        lineStartCoord,
        lineEndCoord,
        axisWidth,
        axisMin,
        fontSize: avgFontSize,
        isBold,
        endedWithSoftHyphen,
        bandKind,
      });
    }
  }

  return segments;
}

function buildLineSegmentsForPage(
  pageNumber: number,
  items: PositionedItem[],
  bounds: PageBounds,
): LineSegment[] {
  if (items.length === 0) {
    return [];
  }
  const byOrientation: Record<TextOrientation, PositionedItem[]> = {
    horizontal: [],
    rot90: [],
    rot270: [],
  };
  for (const item of items) {
    byOrientation[item.orientation].push(item);
  }
  return [
    ...buildLineSegmentsForOrientation(pageNumber, byOrientation.horizontal, 'horizontal', bounds),
    ...buildLineSegmentsForOrientation(pageNumber, byOrientation.rot90, 'rot90', bounds),
    ...buildLineSegmentsForOrientation(pageNumber, byOrientation.rot270, 'rot270', bounds),
  ];
}

function suppressHeaderFooterMargins(
  pagesSegments: LineSegment[][],
  numPages: number,
): LineSegment[][] {
  if (numPages < 2) {
    return pagesSegments;
  }

  const repeatThreshold = Math.max(2, Math.ceil(numPages * 0.5));
  const marginCounts = new Map<string, Set<number>>();

  for (const pageSegs of pagesSegments) {
    for (const seg of pageSegs) {
      if (seg.bandKind === 'body') {
        continue;
      }
      const key = `${seg.bandKind}|${seg.text.trim().toLowerCase()}`;
      let pagesSet = marginCounts.get(key);
      if (!pagesSet) {
        pagesSet = new Set<number>();
        marginCounts.set(key, pagesSet);
      }
      pagesSet.add(seg.pageNumber);
    }
  }

  return pagesSegments.map((pageSegs) =>
    pageSegs.filter((seg) => {
      if (seg.bandKind === 'body') {
        return true;
      }
      const trimmed = seg.text.trim();
      if (PAGE_X_OF_Y_RE.test(trimmed)) {
        return false;
      }
      if (STANDALONE_DIGITS_RE.test(trimmed)) {
        return false;
      }
      const key = `${seg.bandKind}|${trimmed.toLowerCase()}`;
      const seenPages = marginCounts.get(key)?.size ?? 0;
      if (seenPages >= repeatThreshold) {
        return false;
      }
      return true;
    }),
  );
}

function orderBandSegments(band: LineSegment[], axisWidth: number): LineSegment[] {
  if (band.length < 4) {
    return [...band]
      .sort((a, b) => a.lineStepCoord - b.lineStepCoord || a.lineStartCoord - b.lineStartCoord)
      .map((s) => ({ ...s, colIndex: 0 }));
  }

  // Merge along-line intervals to detect whitespace gutter > 15% of axis width
  const intervals = band
    .map((s) => ({ start: s.lineStartCoord, end: s.lineEndCoord }))
    .sort((a, b) => a.start - b.start);

  const merged: Array<{ start: number; end: number }> = [];
  for (const iv of intervals) {
    const last = merged[merged.length - 1];
    if (!last || iv.start > last.end + 0.5) {
      merged.push({ ...iv });
    } else {
      last.end = Math.max(last.end, iv.end);
    }
  }

  let bestGap: { start: number; end: number; width: number } | null = null;
  for (let i = 0; i < merged.length - 1; i += 1) {
    const gapStart = merged[i].end;
    const gapEnd = merged[i + 1].start;
    const width = gapEnd - gapStart;
    if (width > 0.15 * axisWidth && (!bestGap || width > bestGap.width)) {
      bestGap = { start: gapStart, end: gapEnd, width };
    }
  }

  if (bestGap) {
    const leftCol = band
      .filter((s) => s.lineEndCoord <= bestGap.start + 0.5)
      .sort((a, b) => a.lineStepCoord - b.lineStepCoord || a.lineStartCoord - b.lineStartCoord)
      .map((s) => ({ ...s, colIndex: 0 }));
    const rightCol = band
      .filter((s) => s.lineStartCoord >= bestGap.end - 0.5)
      .sort((a, b) => a.lineStepCoord - b.lineStepCoord || a.lineStartCoord - b.lineStartCoord)
      .map((s) => ({ ...s, colIndex: 1 }));

    if (
      leftCol.length >= 1 &&
      rightCol.length >= 1 &&
      leftCol.length + rightCol.length === band.length
    ) {
      return [...leftCol, ...rightCol];
    }
  }

  return [...band]
    .sort((a, b) => a.lineStepCoord - b.lineStepCoord || a.lineStartCoord - b.lineStartCoord)
    .map((s) => ({ ...s, colIndex: 0 }));
}

function orderOrientationSegments(segments: LineSegment[]): LineSegment[] {
  if (segments.length === 0) {
    return [];
  }

  const axisWidth = segments[0].axisWidth;
  const axisMin = segments[0].axisMin;
  const pageCenter = axisMin + axisWidth / 2;

  const sorted = [...segments].sort(
    (a, b) => a.lineStepCoord - b.lineStepCoord || a.lineStartCoord - b.lineStartCoord,
  );

  // Detect line positions that contain multiple segments (concurrent columns on that baseline)
  const isSpanningSegment = (seg: LineSegment, idx: number): boolean => {
    const width = seg.lineEndCoord - seg.lineStartCoord;
    if (width > 0.55 * axisWidth) {
      return true;
    }
    const center = (seg.lineStartCoord + seg.lineEndCoord) / 2;
    const isCentered =
      Math.abs(center - pageCenter) <= 0.1 * axisWidth &&
      seg.lineStartCoord < axisMin + 0.45 * axisWidth &&
      seg.lineEndCoord > axisMin + 0.55 * axisWidth;
    if (!isCentered) {
      return false;
    }
    const hasSameStepSibling = sorted.some(
      (other, j) =>
        j !== idx &&
        Math.abs(other.lineStepCoord - seg.lineStepCoord) <=
          0.45 * Math.max(other.fontSize, seg.fontSize),
    );
    return !hasSameStepSibling;
  };

  const ordered: LineSegment[] = [];
  let currentBand: LineSegment[] = [];

  for (let i = 0; i < sorted.length; i += 1) {
    const seg = sorted[i];
    if (isSpanningSegment(seg, i)) {
      if (currentBand.length > 0) {
        ordered.push(...orderBandSegments(currentBand, axisWidth));
        currentBand = [];
      }
      ordered.push({ ...seg, colIndex: 0 });
    } else {
      currentBand.push(seg);
    }
  }

  if (currentBand.length > 0) {
    ordered.push(...orderBandSegments(currentBand, axisWidth));
  }

  return ordered;
}

function orderPageBands(segments: LineSegment[]): LineSegment[] {
  if (segments.length === 0) {
    return [];
  }
  const horizontal = segments.filter((s) => s.orientation === 'horizontal');
  const rot90 = segments.filter((s) => s.orientation === 'rot90');
  const rot270 = segments.filter((s) => s.orientation === 'rot270');

  return [
    ...orderOrientationSegments(horizontal),
    ...orderOrientationSegments(rot90),
    ...orderOrientationSegments(rot270),
  ];
}

function computeMedianFontSize(segments: LineSegment[]): number {
  const weights: Array<{ size: number; weight: number }> = [];
  let totalWeight = 0;

  for (const seg of segments) {
    const w = Math.max(1, seg.text.length);
    weights.push({ size: seg.fontSize, weight: w });
    totalWeight += w;
  }

  if (weights.length === 0) {
    return 12;
  }

  weights.sort((a, b) => a.size - b.size);
  const half = totalWeight / 2;
  let acc = 0;
  for (const entry of weights) {
    acc += entry.weight;
    if (acc >= half) {
      return entry.size;
    }
  }
  return weights[Math.floor(weights.length / 2)].size;
}

function computeMedianLineHeight(
  segments: LineSegment[],
  medianFontSize: number,
): number {
  const diffs: number[] = [];
  for (let i = 1; i < segments.length; i += 1) {
    const prev = segments[i - 1];
    const curr = segments[i];
    if (
      prev.pageNumber !== curr.pageNumber ||
      prev.orientation !== curr.orientation ||
      prev.colIndex !== curr.colIndex
    ) {
      continue;
    }
    const dy = curr.lineStepCoord - prev.lineStepCoord;
    if (dy > 0.4 * medianFontSize && dy < 3.0 * medianFontSize) {
      diffs.push(dy);
    }
  }
  if (diffs.length === 0) {
    return medianFontSize * 1.25;
  }
  diffs.sort((a, b) => a - b);
  return diffs[Math.floor((diffs.length - 1) / 2)];
}

function inferHeadingLevel(
  seg: LineSegment,
  medianFontSize: number,
): 1 | 2 | 3 | undefined {
  const ratio = seg.fontSize / Math.max(1, medianFontSize);
  if (ratio >= 1.55) {
    return 1;
  }
  if (ratio >= 1.25) {
    return 2;
  }
  if (ratio >= 1.12) {
    return 3;
  }
  if (
    seg.isBold &&
    seg.text.length <= 90 &&
    !/[.,;:]$/.test(seg.text) &&
    !LIST_ITEM_RE.test(seg.text)
  ) {
    return 3;
  }
  return undefined;
}

function joinSegmentText(
  prevText: string,
  nextText: string,
  prevEndedSoftHyphen: boolean,
): string {
  if (prevEndedSoftHyphen) {
    return `${prevText}${nextText}`;
  }
  if (
    /[A-Za-z\u00C0-\u024F]-$/.test(prevText) &&
    /^[a-z\u00C0-\u024F]/.test(nextText)
  ) {
    return `${prevText.slice(0, -1)}${nextText}`;
  }
  return `${prevText} ${nextText}`;
}

export async function extractPdfFromBytes(
  bytes: Uint8Array,
  title: string,
  url: string,
  deps: PdfGetDocumentDeps,
): Promise<RawExtractionPayload> {
  if (!bytes || bytes.byteLength === 0) {
    return {
      kind: 'error',
      errorCode: 'PDF_EMPTY',
      url,
      message: 'This PDF file is empty.',
    };
  }

  let pdfDoc: PdfDocumentProxyLike | null = null;
  try {
    const task = deps.getDocument({
      data: bytes,
      disableFontFace: true,
      isEvalSupported: false,
      verbosity: 0,
    });
    pdfDoc = await task.promise;

    if (!pdfDoc || pdfDoc.numPages <= 0) {
      return {
        kind: 'error',
        errorCode: 'PDF_EMPTY',
        url,
        message: 'This PDF contains no readable pages.',
      };
    }

    const pagesSegments: LineSegment[][] = [];

    for (let pageNum = 1; pageNum <= pdfDoc.numPages; pageNum += 1) {
      const page = await pdfDoc.getPage(pageNum);
      const textContent = await page.getTextContent();
      const styles = textContent.styles ?? {};

      const positioned: PositionedItem[] = [];
      for (const rawItem of textContent.items) {
        if (!isTextItem(rawItem)) {
          continue;
        }
        const str = rawItem.str ?? '';
        if (str.length === 0 || str.trim().length === 0) {
          continue;
        }
        const tx = rawItem.transform ?? [12, 0, 0, 12, 0, 0];
        const a = Number(tx[0]) || 0;
        const b = Number(tx[1]) || 0;
        const x = Number(tx[4]) || 0;
        const y = Number(tx[5]) || 0;
        const fontSize = Math.hypot(a, b) || rawItem.height || 12;
        const width =
          typeof rawItem.width === 'number' && rawItem.width >= 0
            ? rawItem.width
            : str.length * fontSize * 0.5;
        const fontName = rawItem.fontName ?? '';
        const fontFamily = styles[fontName]?.fontFamily ?? '';
        const isBold = BOLD_FONT_RE.test(fontName) || BOLD_FONT_RE.test(fontFamily);

        let orientation: TextOrientation = 'horizontal';
        let stepPos = -y;
        let runStart = x;
        let runEnd = x + width;

        if (Math.abs(b) > Math.abs(a) * 1.5) {
          if (b >= 0) {
            orientation = 'rot90';
            stepPos = x;
            runStart = y;
            runEnd = y + width;
          } else {
            orientation = 'rot270';
            stepPos = -x;
            runStart = -y;
            runEnd = -y + width;
          }
        }

        positioned.push({
          str,
          x,
          y,
          width,
          fontSize,
          isBold,
          orientation,
          stepPos,
          runStart,
          runEnd,
        });
      }

      const bounds = getPageBounds(page, positioned);
      pagesSegments.push(buildLineSegmentsForPage(pageNum, positioned, bounds));
    }

    const cleanedMarginPages = suppressHeaderFooterMargins(
      pagesSegments,
      pdfDoc.numPages,
    );

    const orderedSegments: LineSegment[] = [];
    for (let i = 0; i < cleanedMarginPages.length; i += 1) {
      orderedSegments.push(...orderPageBands(cleanedMarginPages[i]));
    }

    if (orderedSegments.length === 0) {
      return {
        kind: 'error',
        errorCode: 'PDF_EMPTY',
        url,
        message:
          'No extractable text was found in this PDF. It may be a scanned image-only document.',
      };
    }

    const medianFontSize = computeMedianFontSize(orderedSegments);
    const medianLineHeight = computeMedianLineHeight(orderedSegments, medianFontSize);

    // Assemble semantic blocks
    interface DraftBlock {
      kind: BlockKind;
      headingLevel?: 1 | 2 | 3 | 4 | 5 | 6;
      rawText: string;
      pageNumber: number;
      lastSeg: LineSegment;
      bodyStartCoord: number;
    }

    const drafts: DraftBlock[] = [];

    for (const seg of orderedSegments) {
      const headingLevel = inferHeadingLevel(seg, medianFontSize);
      const isListLine = headingLevel === undefined && LIST_ITEM_RE.test(seg.text);
      const normalizedSegText = isListLine
        ? seg.text.replace(BULLET_GLYPH_PREFIX_RE, '')
        : seg.text;

      const prevDraft = drafts[drafts.length - 1];

      if (headingLevel !== undefined) {
        // Merge consecutive wrapped lines of the same heading level
        if (
          prevDraft &&
          prevDraft.headingLevel === headingLevel &&
          prevDraft.pageNumber === seg.pageNumber &&
          prevDraft.lastSeg.orientation === seg.orientation &&
          prevDraft.lastSeg.colIndex === seg.colIndex &&
          seg.lineStepCoord - prevDraft.lastSeg.lineStepCoord <=
            1.75 * Math.max(seg.fontSize, prevDraft.lastSeg.fontSize) &&
          prevDraft.rawText.length + normalizedSegText.length <= 200
        ) {
          prevDraft.rawText = joinSegmentText(
            prevDraft.rawText,
            normalizedSegText,
            prevDraft.lastSeg.endedWithSoftHyphen,
          );
          prevDraft.lastSeg = seg;
        } else {
          drafts.push({
            kind: `h${headingLevel}` as BlockKind,
            headingLevel,
            rawText: normalizedSegText,
            pageNumber: seg.pageNumber,
            lastSeg: seg,
            bodyStartCoord: seg.lineStartCoord,
          });
        }
        continue;
      }

      if (isListLine) {
        drafts.push({
          kind: 'li',
          rawText: normalizedSegText,
          pageNumber: seg.pageNumber,
          lastSeg: seg,
          bodyStartCoord: seg.lineStartCoord,
        });
        continue;
      }

      // Body prose line: decide whether to continue previous paragraph/list-item or start new 'p'
      let canMergeIntoPrev = false;
      if (prevDraft && (prevDraft.kind === 'p' || prevDraft.kind === 'li')) {
        const samePage = prevDraft.pageNumber === seg.pageNumber;
        const sameOrientation = prevDraft.lastSeg.orientation === seg.orientation;
        const sameCol = prevDraft.lastSeg.colIndex === seg.colIndex;

        if (samePage && sameOrientation && sameCol) {
          const dy = seg.lineStepCoord - prevDraft.lastSeg.lineStepCoord;
          const hasParagraphGap = dy > 1.35 * medianLineHeight;
          const hasIndentShift =
            seg.lineStartCoord - prevDraft.bodyStartCoord > 0.75 * medianFontSize &&
            /[.!?]["')\]]?$/.test(prevDraft.rawText);

          if (!hasParagraphGap && !hasIndentShift && dy >= -0.25 * medianFontSize) {
            canMergeIntoPrev = true;
            // Track true left margin of wrapped lines (line 2+ may sit left of first-line indent)
            if (seg.lineStartCoord < prevDraft.bodyStartCoord) {
              prevDraft.bodyStartCoord = seg.lineStartCoord;
            }
          }
        } else if (sameOrientation) {
          // Cross-column or cross-page continuation only for genuine mid-sentence wrapped prose
          const prevTrimmed = prevDraft.rawText.trim();
          const endedSentence = /[.!?:]["')\]]?$/.test(prevTrimmed);
          const isShortStubOrNumber =
            /^\d+$/.test(prevTrimmed) || prevTrimmed.length < 20;
          if (
            !endedSentence &&
            !isShortStubOrNumber &&
            prevDraft.kind === 'p'
          ) {
            canMergeIntoPrev = true;
          }
        }
      }

      if (canMergeIntoPrev && prevDraft) {
        prevDraft.rawText = joinSegmentText(
          prevDraft.rawText,
          normalizedSegText,
          prevDraft.lastSeg.endedWithSoftHyphen,
        );
        prevDraft.lastSeg = seg;
      } else {
        drafts.push({
          kind: 'p',
          rawText: normalizedSegText,
          pageNumber: seg.pageNumber,
          lastSeg: seg,
          bodyStartCoord: seg.lineStartCoord,
        });
      }
    }

    const blocks: RawBlock[] = [];
    for (const draft of drafts) {
      const cleaned = cleanSpokenText(draft.rawText);
      if (!cleaned) {
        continue;
      }
      const blk: RawBlock = {
        kind: draft.kind,
        text: cleaned,
        pageNumber: draft.pageNumber,
      };
      if (draft.headingLevel !== undefined) {
        blk.headingLevel = draft.headingLevel;
      }
      blocks.push(blk);
    }

    assignListIndices(blocks);

    if (blocks.length === 0) {
      return {
        kind: 'error',
        errorCode: 'PDF_EMPTY',
        url,
        message:
          'No extractable text remained after cleaning. The PDF may contain only images or non-text noise.',
      };
    }

    const resolvedTitle = cleanSpokenText(title) || url;
    return {
      kind: 'blocks',
      sourceType: 'pdf',
      title: resolvedTitle,
      url,
      blocks,
    };
  } finally {
    try {
      await pdfDoc?.destroy?.();
    } catch {
      // Ignore cleanup errors
    }
  }
}
