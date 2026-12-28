import type {
  ActiveEngineKind,
  VoiceInfo,
  VoicePreferenceMap,
} from '../shared/types.js';
import { baseLanguage, normalizeBcp47 } from './language-detector.js';

export interface ResolveVoiceOptions {
  activeEngine?: ActiveEngineKind;
}

export interface ResolvedVoice {
  voice: VoiceInfo | null;
  lang: string;
  voiceId: string | null;
}

const PREFERRED_LOCALE_BY_BASE: Record<string, string[]> = {
  en: ['en-US', 'en-GB'],
  es: ['es-ES', 'es-US', 'es-419'],
  fr: ['fr-FR', 'fr-CA'],
  de: ['de-DE'],
  ja: ['ja-JP'],
  zh: ['cmn-CN', 'cmn-Hans-CN', 'zh-CN'],
  cmn: ['cmn-CN', 'cmn-Hans-CN', 'zh-CN'],
  yue: ['yue-HK', 'yue-Hant-HK', 'zh-HK'],
  pt: ['pt-BR', 'pt-PT'],
  ar: ['ar-XA', 'ar-SA'],
  ko: ['ko-KR'],
  it: ['it-IT'],
  hi: ['hi-IN'],
  ru: ['ru-RU'],
  nl: ['nl-NL', 'nl-BE'],
  pl: ['pl-PL'],
  tr: ['tr-TR'],
  vi: ['vi-VN'],
  th: ['th-TH'],
  uk: ['uk-UA'],
  bn: ['bn-IN', 'bn-BD'],
  sw: ['sw-KE', 'sw-TZ'],
  fil: ['fil-PH', 'tl-PH'],
  tl: ['fil-PH', 'tl-PH'],
  nb: ['nb-NO', 'no-NO'],
  no: ['nb-NO', 'no-NO'],
  he: ['he-IL', 'iw-IL'],
  iw: ['he-IL', 'iw-IL'],
  id: ['id-ID', 'in-ID'],
  sv: ['sv-SE'],
  da: ['da-DK'],
  fi: ['fi-FI'],
  cs: ['cs-CZ'],
  el: ['el-GR'],
  ro: ['ro-RO'],
  hu: ['hu-HU'],
  sk: ['sk-SK'],
  bg: ['bg-BG'],
  ca: ['ca-ES'],
  sr: ['sr-RS'],
  hr: ['hr-HR'],
  ms: ['ms-MY'],
  ta: ['ta-IN'],
  te: ['te-IN'],
  ml: ['ml-IN'],
  kn: ['kn-IN'],
  mr: ['mr-IN'],
  gu: ['gu-IN'],
  pa: ['pa-IN'],
  ur: ['ur-PK', 'ur-IN'],
  af: ['af-ZA'],
  is: ['is-IS'],
  lv: ['lv-LV'],
  lt: ['lt-LT'],
  et: ['et-EE'],
  sl: ['sl-SI'],
};

const BASE_ALIAS_PAIRS: Record<string, string[]> = {
  tl: ['tl', 'fil'],
  fil: ['fil', 'tl'],
  nb: ['nb', 'no'],
  no: ['no', 'nb'],
  he: ['he', 'iw'],
  iw: ['iw', 'he'],
  id: ['id', 'in'],
  in: ['in', 'id'],
  yi: ['yi', 'ji'],
  ji: ['ji', 'yi'],
  ro: ['ro', 'mo'],
  mo: ['mo', 'ro'],
  zh: ['zh', 'cmn'],
  cmn: ['cmn', 'zh'],
};

const CANTONESE_TAGS = new Set([
  'zh-HK',
  'zh-Hant-HK',
  'yue',
  'yue-HK',
  'yue-Hant-HK',
]);

const SIMPLIFIED_MANDARIN_TAGS = new Set([
  'zh-CN',
  'zh-Hans',
  'zh-Hans-CN',
  'cmn-CN',
  'cmn-Hans-CN',
]);

const TRADITIONAL_MANDARIN_TAGS = new Set([
  'zh-TW',
  'zh-Hant',
  'zh-Hant-TW',
  'cmn-TW',
  'cmn-Hant-TW',
]);

function isCantoneseTag(tag: string): boolean {
  const norm = normalizeBcp47(tag);
  const base = baseLanguage(norm);
  return (
    CANTONESE_TAGS.has(norm) ||
    base === 'yue' ||
    ((base === 'zh' || base === 'cmn') && norm.endsWith('-HK'))
  );
}

function getExactAliasTags(canonicalTag: string): string[] {
  const out = new Set<string>([canonicalTag]);

  if (CANTONESE_TAGS.has(canonicalTag) || canonicalTag === 'yue') {
    for (const tag of CANTONESE_TAGS) {
      out.add(tag);
    }
    return [...out];
  }

  if (SIMPLIFIED_MANDARIN_TAGS.has(canonicalTag)) {
    for (const tag of SIMPLIFIED_MANDARIN_TAGS) {
      out.add(tag);
    }
    return [...out];
  }

  if (TRADITIONAL_MANDARIN_TAGS.has(canonicalTag)) {
    for (const tag of TRADITIONAL_MANDARIN_TAGS) {
      out.add(tag);
    }
    return [...out];
  }

  const parts = canonicalTag.split('-');
  const primary = parts[0].toLowerCase();
  const rest = parts.slice(1).join('-');
  const baseAliases = BASE_ALIAS_PAIRS[primary];
  if (baseAliases) {
    for (const aliasBase of baseAliases) {
      out.add(rest ? `${aliasBase}-${rest}` : aliasBase);
    }
  }

  return [...out];
}

function getPreferredLocales(canonicalTag: string): string[] {
  if (CANTONESE_TAGS.has(canonicalTag) || canonicalTag === 'yue') {
    return ['yue-HK', 'yue-Hant-HK', 'zh-HK', 'zh-Hant-HK'];
  }
  if (TRADITIONAL_MANDARIN_TAGS.has(canonicalTag)) {
    return ['cmn-TW', 'cmn-Hant-TW', 'zh-TW', 'cmn-CN', 'cmn-Hans-CN', 'zh-CN'];
  }
  if (SIMPLIFIED_MANDARIN_TAGS.has(canonicalTag) || canonicalTag === 'cmn') {
    return ['cmn-CN', 'cmn-Hans-CN', 'zh-CN', 'cmn-TW', 'zh-TW'];
  }

  const base = baseLanguage(canonicalTag);
  return PREFERRED_LOCALE_BY_BASE[base] ?? [];
}

function getEquivalentBases(canonicalTag: string): Set<string> {
  if (isCantoneseTag(canonicalTag)) {
    return new Set(['yue']);
  }
  const base = baseLanguage(canonicalTag);
  const aliases = BASE_ALIAS_PAIRS[base];
  return new Set(aliases ?? [base]);
}

function pickHighestQuality(voices: VoiceInfo[]): VoiceInfo | null {
  if (voices.length === 0) {
    return null;
  }
  const sorted = [...voices].sort((a, b) => {
    const scoreDiff = (b.qualityScore ?? 0) - (a.qualityScore ?? 0);
    if (scoreDiff !== 0) {
      return scoreDiff;
    }
    return 0;
  });
  return sorted[0];
}

function buildPreferenceLookup(
  preferences: VoicePreferenceMap,
): Map<string, string> {
  const map = new Map<string, string>();
  if (!preferences || typeof preferences !== 'object') {
    return map;
  }
  for (const [rawKey, rawVal] of Object.entries(preferences)) {
    if (typeof rawKey !== 'string' || typeof rawVal !== 'string') {
      continue;
    }
    const val = rawVal.trim();
    if (!val) {
      continue;
    }
    const trimmedKey = rawKey.trim();
    if (trimmedKey) {
      map.set(trimmedKey.toLowerCase(), val);
      const normKey = normalizeBcp47(trimmedKey);
      if (normKey && !map.has(normKey.toLowerCase())) {
        map.set(normKey.toLowerCase(), val);
      }
    }
  }
  return map;
}

function getPreferenceKeysInOrder(
  rawTargetLang: string,
  canonicalTag: string,
): string[] {
  const keys: string[] = [];
  const seen = new Set<string>();
  const add = (key: string): void => {
    const lower = key.trim().toLowerCase();
    if (lower && !seen.has(lower)) {
      seen.add(lower);
      keys.push(lower);
    }
  };

  add(rawTargetLang);
  add(canonicalTag);
  for (const exactAlias of getExactAliasTags(canonicalTag)) {
    add(exactAlias);
  }
  if (isCantoneseTag(canonicalTag)) {
    add('yue');
  } else {
    const base = baseLanguage(canonicalTag);
    add(base);
    for (const eqBase of getEquivalentBases(canonicalTag)) {
      add(eqBase);
    }
  }
  return keys;
}

function normalizedVoiceLang(voice: VoiceInfo): string {
  return normalizeBcp47(voice.lang) || voice.lang.trim();
}

/**
 * Resolves the best voice for any BCP-47 language tag across user overrides,
 * exact/alias BCP-47 matches, preferred regional defaults, base/alias-base fallback,
 * and graceful degradation when no matching voice is present.
 */
export function resolveVoiceForLanguage(
  targetLang: string,
  availableVoices: VoiceInfo[],
  preferences: VoicePreferenceMap,
  options?: ResolveVoiceOptions,
): ResolvedVoice {
  const canonicalTag = normalizeBcp47(targetLang) || 'en-US';

  const pool =
    options?.activeEngine !== undefined
      ? availableVoices.filter((v) => v.engine === options.activeEngine)
      : availableVoices;

  // 1. User explicit override (matching canonical tag, alias tag, or base lang).
  const prefLookup = buildPreferenceLookup(preferences);
  for (const key of getPreferenceKeysInOrder(targetLang, canonicalTag)) {
    const prefVoiceId = prefLookup.get(key);
    if (!prefVoiceId) {
      continue;
    }
    const matched = pool.find(
      (v) => v.id === prefVoiceId || v.name === prefVoiceId,
    );
    if (matched) {
      return {
        voice: matched,
        lang: normalizedVoiceLang(matched) || canonicalTag,
        voiceId: matched.id,
      };
    }
  }

  // 2. Exact BCP-47 or bidirectional macrolanguage alias match.
  const exactTags = new Set(getExactAliasTags(canonicalTag));
  const exactMatches = pool.filter((v) => {
    const normVoice = normalizeBcp47(v.lang);
    const rawTrimmed = v.lang.trim();
    return exactTags.has(normVoice) || exactTags.has(rawTrimmed);
  });
  const bestExact = pickHighestQuality(exactMatches);
  if (bestExact) {
    return {
      voice: bestExact,
      lang: normalizedVoiceLang(bestExact) || canonicalTag,
      voiceId: bestExact.id,
    };
  }

  // 3. Preferred default-locale match for base / equivalent-base.
  const preferredLocales = getPreferredLocales(canonicalTag);
  for (const preferredLocale of preferredLocales) {
    const localeMatches = pool.filter(
      (v) => normalizeBcp47(v.lang) === preferredLocale,
    );
    const bestLocale = pickHighestQuality(localeMatches);
    if (bestLocale) {
      return {
        voice: bestLocale,
        lang: normalizedVoiceLang(bestLocale) || canonicalTag,
        voiceId: bestLocale.id,
      };
    }
  }

  // 4. General base-language or equivalent-base fallback (works for ANY language).
  const targetIsCantonese = isCantoneseTag(canonicalTag);
  const equivalentBases = getEquivalentBases(canonicalTag);
  const baseMatches = pool.filter((v) => {
    const normVoice = normalizeBcp47(v.lang);
    if (!normVoice) {
      return false;
    }
    const voiceIsCantonese = isCantoneseTag(normVoice);
    if (targetIsCantonese !== voiceIsCantonese) {
      return false;
    }
    const voiceBase = baseLanguage(normVoice);
    const rawVoiceBase = v.lang.trim().split(/[-_]/)[0]?.toLowerCase() ?? '';
    return equivalentBases.has(voiceBase) || equivalentBases.has(rawVoiceBase);
  });
  const bestBase = pickHighestQuality(baseMatches);
  if (bestBase) {
    return {
      voice: bestBase,
      lang: normalizedVoiceLang(bestBase) || canonicalTag,
      voiceId: bestBase.id,
    };
  }

  // 5. Graceful fallback when no matching voice is available.
  return {
    voice: null,
    lang: canonicalTag,
    voiceId: null,
  };
}
