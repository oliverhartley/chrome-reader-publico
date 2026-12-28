import type { LanguageDetectionResult, RawBlock } from '../shared/types.js';

export interface DetectLanguageResultLike {
  isReliable: boolean;
  languages: Array<{ language: string; percentage: number }>;
}

export type DetectLanguageFn = (text: string) => Promise<DetectLanguageResultLike>;

const LEGACY_PRIMARY_MAP: Record<string, string> = {
  iw: 'he',
  in: 'id',
  ji: 'yi',
  mo: 'ro',
  no: 'nb',
};

const UNDETERMINED_TAGS = new Set(['und', 'zxx', 'mul', 'mis', 'zz']);

const MAX_DOC_SAMPLE_CHARS = 1500;
const MIN_PARAGRAPH_ALPHA_CHARS = 40;
const DOC_RELIABLE_THRESHOLD = 50;
const DOC_NO_HTML_LANG_THRESHOLD = 65;
const PARAGRAPH_SWITCH_THRESHOLD = 70;

/**
 * Normalizes a BCP-47 language tag (casing, underscore->hyphen, legacy ISO codes,
 * and generic Chinese defaults `zh` -> `zh-CN`, `zh-Hant` -> `zh-TW`).
 * Returns empty string `""` for empty, undetermined, or invalid tags.
 */
export function normalizeBcp47(tag: string): string {
  if (typeof tag !== 'string') {
    return '';
  }

  const trimmed = tag.trim().replace(/_/g, '-');
  if (trimmed.length === 0) {
    return '';
  }

  // Reject tags containing invalid characters or empty subtags.
  if (!/^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{1,8})*$/.test(trimmed)) {
    return '';
  }

  const rawParts = trimmed.split('-');
  const rawPrimary = rawParts[0].toLowerCase();
  if (UNDETERMINED_TAGS.has(rawPrimary)) {
    return '';
  }

  const primary = LEGACY_PRIMARY_MAP[rawPrimary] ?? rawPrimary;
  const formatted: string[] = [primary];
  let script: string | null = null;
  let hasRegion = false;
  let inExtension = false;
  let inPrivateUse = false;

  for (let i = 1; i < rawParts.length; i += 1) {
    const part = rawParts[i];
    if (inPrivateUse) {
      formatted.push(part.toLowerCase());
      continue;
    }

    if (part.length === 1) {
      const singleton = part.toLowerCase();
      if (i + 1 >= rawParts.length) {
        return '';
      }
      if (singleton === 'x') {
        inPrivateUse = true;
        inExtension = true;
      } else {
        if (rawParts[i + 1].length < 2) {
          return '';
        }
        inExtension = true;
      }
      formatted.push(singleton);
      continue;
    }

    if (inExtension) {
      formatted.push(part.toLowerCase());
      continue;
    }

    if (/^[a-zA-Z]{4}$/.test(part)) {
      const titled = part[0].toUpperCase() + part.slice(1).toLowerCase();
      if (!script) {
        script = titled;
      }
      formatted.push(titled);
    } else if (/^(?:[a-zA-Z]{2}|\d{3})$/.test(part)) {
      hasRegion = true;
      formatted.push(part.toUpperCase());
    } else {
      formatted.push(part.toLowerCase());
    }
  }

  if (primary === 'zh' && !hasRegion && !inExtension) {
    if (script === 'Hant') {
      return 'zh-TW';
    }
    if (!script) {
      return 'zh-CN';
    }
  }

  return formatted.join('-');
}

/**
 * Returns the canonical lowercased primary language subtag (e.g. 'en-US' -> 'en').
 */
export function baseLanguage(tag: string): string {
  const normalized = normalizeBcp47(tag);
  if (!normalized) {
    return '';
  }
  return normalized.split('-')[0].toLowerCase();
}

async function detectWithChromeI18n(text: string): Promise<DetectLanguageResultLike> {
  if (
    typeof chrome === 'undefined' ||
    !chrome.i18n ||
    typeof chrome.i18n.detectLanguage !== 'function'
  ) {
    return { isReliable: false, languages: [] };
  }

  return new Promise<DetectLanguageResultLike>((resolve) => {
    let settled = false;
    const finish = (res: DetectLanguageResultLike | undefined): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (res && Array.isArray(res.languages)) {
        resolve({
          isReliable: Boolean(res.isReliable),
          languages: res.languages.map((item) => ({
            language: String(item?.language ?? ''),
            percentage: Number(item?.percentage ?? 0),
          })),
        });
      } else {
        resolve({ isReliable: false, languages: [] });
      }
    };

    try {
      const maybePromise = (
        chrome.i18n.detectLanguage as unknown as (
          input: string,
          cb?: (res: DetectLanguageResultLike) => void,
        ) => Promise<DetectLanguageResultLike> | void
      )(text, finish);

      if (
        maybePromise &&
        typeof (maybePromise as Promise<DetectLanguageResultLike>).then === 'function'
      ) {
        (maybePromise as Promise<DetectLanguageResultLike>).then(finish, () =>
          finish({ isReliable: false, languages: [] }),
        );
      }
    } catch {
      finish({ isReliable: false, languages: [] });
    }
  });
}

async function runSafeDetect(
  detectFn: DetectLanguageFn,
  text: string,
): Promise<DetectLanguageResultLike> {
  try {
    const res = await detectFn(text);
    if (!res || !Array.isArray(res.languages)) {
      return { isReliable: false, languages: [] };
    }
    return res;
  } catch {
    return { isReliable: false, languages: [] };
  }
}

function selectTopCandidate(
  res: DetectLanguageResultLike,
): { language: string; base: string; percentage: number } | null {
  const sorted = [...res.languages]
    .filter(
      (item) =>
        item &&
        typeof item.language === 'string' &&
        typeof item.percentage === 'number' &&
        Number.isFinite(item.percentage),
    )
    .sort((a, b) => b.percentage - a.percentage);

  for (const item of sorted) {
    const normalized = normalizeBcp47(item.language);
    if (normalized) {
      return {
        language: normalized,
        base: baseLanguage(normalized),
        percentage: item.percentage,
      };
    }
  }
  return null;
}

function buildDocumentSample(blocks: RawBlock[]): string {
  const parts: string[] = [];
  let total = 0;

  for (const block of blocks) {
    const text = typeof block?.text === 'string' ? block.text.trim() : '';
    if (!text) {
      continue;
    }
    const separatorLen = parts.length > 0 ? 1 : 0;
    if (total + separatorLen >= MAX_DOC_SAMPLE_CHARS) {
      break;
    }
    const remaining = MAX_DOC_SAMPLE_CHARS - total - separatorLen;
    const slice = text.slice(0, remaining);
    parts.push(slice);
    total += separatorLen + slice.length;
  }

  return parts.join('\n');
}

function extractAlphabeticLength(text: string): number {
  return text.replace(/[\p{N}\p{P}\p{S}\s]+/gu, '').length;
}

/**
 * Resolves the document's primary language (using chrome.i18n.detectLanguage with
 * <html lang> and 'en-US' fallbacks) and optional per-paragraph overrides.
 */
export async function detectDocumentAndBlockLanguages(
  blocks: RawBlock[],
  htmlLang: string | undefined,
  opts: {
    perParagraph?: boolean;
    detectFn?: DetectLanguageFn;
  } = {},
): Promise<{
  primaryLanguage: LanguageDetectionResult;
  blockLanguages: Record<string, string>;
}> {
  const detectFn = opts.detectFn ?? detectWithChromeI18n;
  const perParagraph = Boolean(opts.perParagraph);
  const normalizedHtmlLang = htmlLang ? normalizeBcp47(htmlLang) : '';
  const sample = buildDocumentSample(blocks);

  let primaryLanguage: LanguageDetectionResult;

  if (sample.length > 0) {
    const docResult = await runSafeDetect(detectFn, sample);
    const top = selectTopCandidate(docResult);
    const shouldUseDetected =
      top !== null &&
      ((docResult.isReliable && top.percentage >= DOC_RELIABLE_THRESHOLD) ||
        (!normalizedHtmlLang && top.percentage >= DOC_NO_HTML_LANG_THRESHOLD));

    if (shouldUseDetected && top) {
      primaryLanguage = {
        language: top.language,
        baseLanguage: top.base,
        source: 'chrome-i18n',
        confidence: top.percentage,
        isReliable: Boolean(docResult.isReliable),
      };
    } else if (normalizedHtmlLang) {
      primaryLanguage = {
        language: normalizedHtmlLang,
        baseLanguage: baseLanguage(normalizedHtmlLang),
        source: 'html-lang',
        confidence: 100,
        isReliable: true,
      };
    } else {
      primaryLanguage = {
        language: 'en-US',
        baseLanguage: 'en',
        source: 'default',
        confidence: 0,
        isReliable: false,
      };
    }
  } else if (normalizedHtmlLang) {
    primaryLanguage = {
      language: normalizedHtmlLang,
      baseLanguage: baseLanguage(normalizedHtmlLang),
      source: 'html-lang',
      confidence: 100,
      isReliable: true,
    };
  } else {
    primaryLanguage = {
      language: 'en-US',
      baseLanguage: 'en',
      source: 'default',
      confidence: 0,
      isReliable: false,
    };
  }

  const blockLanguages: Record<string, string> = {};

  if (perParagraph) {
    for (let i = 0; i < blocks.length; i += 1) {
      const text = typeof blocks[i]?.text === 'string' ? blocks[i].text.trim() : '';
      if (!text || extractAlphabeticLength(text) < MIN_PARAGRAPH_ALPHA_CHARS) {
        continue;
      }

      const blockRes = await runSafeDetect(detectFn, text);
      if (!blockRes.isReliable) {
        continue;
      }

      const top = selectTopCandidate(blockRes);
      if (
        top &&
        top.percentage >= PARAGRAPH_SWITCH_THRESHOLD &&
        top.base !== primaryLanguage.baseLanguage
      ) {
        blockLanguages[`blk_${i}`] = top.language;
      }
    }
  }

  return {
    primaryLanguage,
    blockLanguages,
  };
}
