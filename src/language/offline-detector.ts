import type { DetectLanguageResultLike } from './language-detector.js';

export type OfflineLatinLanguage =
  | 'en'
  | 'es'
  | 'fr'
  | 'de'
  | 'pt'
  | 'it'
  | 'nl'
  | 'sv'
  | 'pl'
  | 'tr'
  | 'vi'
  | 'id';

export const SUPPORTED_OFFLINE_LANGUAGES = [
  'ja',
  'ko',
  'zh-CN',
  'zh-TW',
  'ar',
  'ru',
  'uk',
  'el',
  'he',
  'hi',
  'th',
  'en',
  'es',
  'fr',
  'de',
  'pt',
  'it',
  'nl',
  'sv',
  'pl',
  'tr',
  'vi',
  'id',
] as const;

const HIRAGANA_RE = /[\u3040-\u309F]/g;
const KATAKANA_RE = /[\u30A0-\u30FF\uFF65-\uFF9F]/g;
const HAN_RE = /[\u4E00-\u9FFF\u3400-\u4DBF]/g;
const HANGUL_RE = /[\uAC00-\uD7AF\u1100-\u11FF\u3130-\u318F]/g;
const ARABIC_RE = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]/g;
const CYRILLIC_RE = /[\u0400-\u04FF]/g;
const GREEK_RE = /[\u0370-\u03FF\u1F00-\u1FFF]/g;
const HEBREW_RE = /[\u0590-\u05FF]/g;
const DEVANAGARI_RE = /[\u0900-\u097F]/g;
const THAI_RE = /[\u0E00-\u0E7F]/g;
const LATIN_LETTER_RE = /\p{Script=Latin}/gu;
const ANY_LETTER_RE = /\p{L}/gu;

const TRADITIONAL_HAN_DISTINCT_RE =
  /[體國語會這為說時裡麼學點機開門問間書寫讀長東車馬魚鳥龍風雲電網經緯線組織結構發現實際際問題題目標準確認證書畫]/g;
const SIMPLIFIED_HAN_DISTINCT_RE =
  /[体国语会这为说时里么学点机开门问间书写读长东车马鱼鸟龙风云电网经纬线组织结构发现实际问题目标准确认证书画]/g;

const UKRAINIAN_DISTINCT_CHARS_RE = /[іїєґІЇЄҐ]/g;
const RUSSIAN_DISTINCT_CHARS_RE = /[ыэёъЫЭЁЪ]/g;

const UKRAINIAN_WORDS = new Set([
  'і',
  'та',
  'що',
  'це',
  'для',
  'від',
  'як',
  'але',
  'або',
  'чи',
  'він',
  'вона',
  'вони',
  'буде',
  'є',
  'було',
  'бути',
  'який',
  'яка',
  'які',
  'щоб',
  'цього',
  'цієї',
  'між',
  'після',
  'тому',
  'через',
  'також',
  'дуже',
  'лише',
  'тільки',
]);

const RUSSIAN_WORDS = new Set([
  'и',
  'что',
  'это',
  'как',
  'из',
  'для',
  'но',
  'или',
  'он',
  'она',
  'они',
  'быть',
  'был',
  'была',
  'было',
  'есть',
  'будет',
  'который',
  'которая',
  'которые',
  'чтобы',
  'этого',
  'этой',
  'между',
  'после',
  'потому',
  'через',
  'также',
  'очень',
  'только',
  'если',
  'его',
  'её',
  'их',
]);

interface LatinProfile {
  strongWords: ReadonlySet<string>;
  sharedWords: ReadonlySet<string>;
  uniqueCharsRe?: RegExp;
  commonCharsRe?: RegExp;
  trigrams: readonly string[];
  elisionPrefixes?: readonly string[];
  affixPatterns?: readonly RegExp[];
}

const LATIN_PROFILES: Record<OfflineLatinLanguage, LatinProfile> = {
  en: {
    strongWords: new Set([
      'the',
      'and',
      'of',
      'to',
      'that',
      'with',
      'for',
      'this',
      'from',
      'have',
      'has',
      'had',
      'they',
      'their',
      'which',
      'you',
      'your',
      'would',
      'should',
      'could',
      'there',
      'about',
      'been',
      'were',
      'are',
      'not',
      'but',
      'what',
      'when',
      'where',
      'while',
      'into',
      'through',
      'between',
      'other',
      'some',
      'than',
      'its',
      'also',
      'after',
      'before',
      'these',
      'those',
      'because',
      'only',
      'will',
      'can',
      'more',
      'most',
      'such',
      'each',
      'every',
      'both',
      'many',
      'much',
      'very',
      'just',
      'then',
      'now',
      'here',
      'how',
      'who',
      'our',
      'she',
      'him',
      'his',
      'her',
      'them',
      'does',
      'did',
      'doing',
      'being',
      'using',
      'make',
      'made',
      'first',
      'new',
    ]),
    sharedWords: new Set(['in', 'is', 'it', 'on', 'at', 'by', 'as', 'or', 'an', 'was', 'we', 'he', 'so', 'no', 'if', 'up']),
    trigrams: ['the', 'and', 'ing', 'ion', 'tio', 'ati', 'ent', 'tha', 'hat', 'ere', 'for', 'wit', 'ith', 'his', 'her', 'you', 'oul', 'igh'],
    affixPatterns: [/^(?:un|re|dis|over|under)[a-z]{3,}$/, /^[a-z]{3,}(?:ing|tion|sion|ment|ness|able|ible|ally|ed|ly)$/, /(?:n't|'re|'ve|'ll|'s)$/],
  },
  es: {
    strongWords: new Set([
      'los',
      'las',
      'una',
      'unos',
      'unas',
      'del',
      'que',
      'por',
      'para',
      'pero',
      'más',
      'también',
      'este',
      'esta',
      'estos',
      'estas',
      'eso',
      'ese',
      'esa',
      'fue',
      'fueron',
      'era',
      'eran',
      'está',
      'están',
      'estaba',
      'tiene',
      'tienen',
      'hacer',
      'puede',
      'pueden',
      'muy',
      'todo',
      'todos',
      'todas',
      'desde',
      'hasta',
      'donde',
      'cuando',
      'porque',
      'aunque',
      'mientras',
      'sobre',
      'entre',
      'sin',
      'como',
      'hay',
      'sido',
      'cada',
      'otro',
      'otra',
      'otros',
      'otras',
      'mucho',
      'mucha',
      'según',
      'hacia',
      'bajo',
      'durante',
      'antes',
      'después',
      'luego',
      'entonces',
      'ahora',
      'aquí',
      'así',
      'bien',
      'solo',
      'sólo',
      'quien',
      'cual',
      'sus',
      'nuestro',
      'nuestra',
    ]),
    sharedWords: new Set(['el', 'la', 'y', 'en', 'de', 'al', 'es', 'son', 'con', 'se', 'su', 'lo', 'un', 'no', 'si', 'o', 'mi']),
    uniqueCharsRe: /[ñÑ¿¡]/g,
    commonCharsRe: /[áéíóúüÁÉÍÓÚÜ]/g,
    trigrams: ['ión', 'cio', 'que', 'los', 'las', 'est', 'par', 'ara', 'con', 'ent', 'nte', 'ado', 'ido', 'aba', 'del', 'por', 'ien', 'ero'],
    affixPatterns: [/^[a-záéíóúüñ]{3,}(?:ción|sión|mente|ando|iendo|aron|ieron|amos|emos)$/],
  },
  fr: {
    strongWords: new Set([
      'les',
      'des',
      'aux',
      'une',
      'est',
      'sont',
      'était',
      'étaient',
      'dans',
      'pour',
      'avec',
      'sur',
      'sous',
      'sans',
      'qui',
      'que',
      'quoi',
      'dont',
      'où',
      'pas',
      'plus',
      'nous',
      'vous',
      'ils',
      'elles',
      'mais',
      'cet',
      'cette',
      'ces',
      'être',
      'avoir',
      'tout',
      'tous',
      'toute',
      'toutes',
      'très',
      'bien',
      'aussi',
      'comme',
      'fait',
      'peut',
      'peuvent',
      'entre',
      'après',
      'avant',
      'depuis',
      'pendant',
      'toujours',
      'encore',
      'alors',
      'donc',
      'car',
      'chez',
      'vers',
      'elle',
      'lui',
      'leur',
      'leurs',
      'même',
      'autres',
      'autre',
      'chaque',
      'quelque',
      'parce',
      'quand',
      'ainsi',
      'faites',
      'savoir',
      'votre',
      'notre',
    ]),
    sharedWords: new Set(['le', 'la', 'du', 'au', 'un', 'et', 'en', 'de', 'par', 'ne', 'se', 'ce', 'ou', 'si', 'on', 'il', 'mon', 'son']),
    uniqueCharsRe: /[œŒæÆ]/g,
    commonCharsRe: /[àâçéèêëîïôùûüÿÀÂÇÉÈÊËÎÏÔÙÛÜŸ]/g,
    trigrams: ['les', 'des', 'ent', 'ion', 'ait', 'est', 'que', 'our', 'pou', 'dan', 'ans', 'ave', 'vec', 'eau', 'oux', 'tre', 'eme', 'ment'],
    elisionPrefixes: ["l'", "d'", "qu'", "c'", "n'", "s'", "j'", "m'", "t'", "jusqu'", "lorsqu'", "puisqu'"],
    affixPatterns: [/^[a-zàâçéèêëîïôùûüÿœæ]{3,}(?:ement|tion|sion|ais|ait|aient|eux|euse|age|ique)$/],
  },
  de: {
    strongWords: new Set([
      'der',
      'die',
      'das',
      'und',
      'ein',
      'eine',
      'einer',
      'eines',
      'einem',
      'einen',
      'nicht',
      'mit',
      'für',
      'auf',
      'dem',
      'des',
      'den',
      'sich',
      'auch',
      'sind',
      'wird',
      'werden',
      'wurde',
      'wurden',
      'über',
      'bei',
      'nach',
      'aus',
      'noch',
      'oder',
      'aber',
      'wie',
      'wenn',
      'kann',
      'können',
      'haben',
      'hat',
      'hatte',
      'war',
      'waren',
      'durch',
      'zum',
      'zur',
      'vom',
      'beim',
      'als',
      'wir',
      'sie',
      'ihr',
      'ihre',
      'seine',
      'diese',
      'dieser',
      'dieses',
      'alle',
      'alles',
      'schon',
      'mehr',
      'sehr',
      'nur',
      'unter',
      'zwischen',
      'während',
      'weil',
      'dass',
      'immer',
      'wieder',
      'gegen',
      'ohne',
      'heute',
    ]),
    sharedWords: new Set(['ist', 'von', 'zu', 'in', 'im', 'am', 'an', 'um', 'es', 'er', 'so', 'da', 'man']),
    uniqueCharsRe: /[ßẞ]/g,
    commonCharsRe: /[äöüÄÖÜ]/g,
    trigrams: ['sch', 'ich', 'ein', 'ung', 'cht', 'der', 'die', 'das', 'und', 'den', 'gen', 'ten', 'ver', 'ber', 'lic', 'eit', 'ach', 'für'],
    affixPatterns: [/^(?:ver|be|ge|er|ent|zer|über|unter)[a-zäöüß]{3,}$/, /^[a-zäöüß]{3,}(?:ung|heit|keit|schaft|lich|isch|ig|ieren)$/],
  },
  pt: {
    strongWords: new Set([
      'os',
      'as',
      'um',
      'uma',
      'uns',
      'umas',
      'do',
      'da',
      'dos',
      'das',
      'nos',
      'nas',
      'ao',
      'aos',
      'pelo',
      'pela',
      'pelos',
      'pelas',
      'não',
      'sim',
      'são',
      'foi',
      'foram',
      'era',
      'eram',
      'está',
      'estão',
      'tem',
      'têm',
      'tinha',
      'pode',
      'podem',
      'muito',
      'muita',
      'muitos',
      'mais',
      'também',
      'mas',
      'você',
      'vocês',
      'eles',
      'elas',
      'isso',
      'isto',
      'este',
      'esta',
      'esse',
      'essa',
      'entre',
      'até',
      'sobre',
      'para',
      'sem',
      'porque',
      'quando',
      'onde',
      'ainda',
      'já',
      'então',
      'ou',
      'seu',
      'sua',
      'seus',
      'suas',
      'nosso',
      'nossa',
      'mesmo',
      'tudo',
      'todos',
      'todas',
      'sempre',
      'agora',
      'assim',
      'fazer',
      'ser',
    ]),
    sharedWords: new Set(['o', 'a', 'e', 'é', 'em', 'de', 'no', 'na', 'com', 'por', 'que', 'se', 'como', 'eu', 'ele', 'ela']),
    uniqueCharsRe: /[ãõÃÕ]/g,
    commonCharsRe: /[áàâçéêíóôúÁÀÂÇÉÊÍÓÔÚ]/g,
    trigrams: ['ção', 'ões', 'dos', 'das', 'que', 'ent', 'nte', 'par', 'ara', 'com', 'não', 'nha', 'lho', 'ado', 'ido', 'est', 'por', 'mos'],
    affixPatterns: [/^[a-záàâãçéêíóôõú]{3,}(?:ção|ções|mente|ando|endo|indo|aram|eram|iram|inho|inha)$/],
  },
  it: {
    strongWords: new Set([
      'il',
      'lo',
      'gli',
      'uno',
      'del',
      'della',
      'dello',
      'dei',
      'degli',
      'delle',
      'nel',
      'nella',
      'nello',
      'nei',
      'nelle',
      'sul',
      'sulla',
      'sui',
      'sulle',
      'dal',
      'dalla',
      'dai',
      'dalle',
      'alla',
      'alle',
      'agli',
      'sono',
      'era',
      'erano',
      'che',
      'non',
      'per',
      'più',
      'anche',
      'come',
      'questo',
      'questa',
      'questi',
      'queste',
      'quello',
      'quella',
      'quelli',
      'quelle',
      'tra',
      'fra',
      'dopo',
      'prima',
      'essere',
      'avere',
      'hanno',
      'può',
      'possono',
      'molto',
      'molta',
      'molti',
      'tutto',
      'tutti',
      'tutte',
      'perché',
      'quando',
      'dove',
      'mentre',
      'ogni',
      'sempre',
      'ancora',
      'così',
      'quindi',
      'oppure',
      'loro',
      'nostro',
      'nostra',
      'altro',
      'altra',
      'altri',
      'altre',
      'solo',
      'stato',
      'stata',
      'fatto',
    ]),
    sharedWords: new Set(['la', 'le', 'i', 'e', 'è', 'un', 'una', 'di', 'a', 'da', 'in', 'con', 'su', 'al', 'ma', 'si', 'ci', 'ha', 'ho']),
    commonCharsRe: /[àèéìòóùÀÈÉÌÒÓÙ]/g,
    trigrams: ['zio', 'ion', 'gli', 'che', 'lla', 'ell', 'ono', 'ato', 'ito', 'uto', 'per', 'con', 'del', 'nel', 'que', 'est', 'ent', 'ame'],
    elisionPrefixes: ["l'", "un'", "dell'", "all'", "nell'", "dall'", "sull'", "quest'", "quell'", "c'"],
    affixPatterns: [/^[a-zàèéìòóù]{3,}(?:zione|zioni|mente|ando|endo|ato|ata|ati|ate|issimo|issima)$/],
  },
  nl: {
    strongWords: new Set([
      'het',
      'een',
      'van',
      'niet',
      'zijn',
      'voor',
      'ook',
      'maar',
      'aan',
      'bij',
      'uit',
      'naar',
      'wordt',
      'worden',
      'werd',
      'werden',
      'deze',
      'dit',
      'heeft',
      'hebben',
      'hadden',
      'kunnen',
      'kan',
      'moeten',
      'moet',
      'tussen',
      'zonder',
      'tegen',
      'omdat',
      'wanneer',
      'terwijl',
      'alleen',
      'welke',
      'onder',
      'zoals',
      'meer',
      'veel',
      'zeer',
      'alle',
      'alles',
      'nog',
      'wel',
      'hier',
      'daar',
      'waar',
      'hoe',
      'wie',
      'hun',
      'onze',
      'ons',
      'zij',
      'wij',
      'jullie',
      'mijn',
      'haar',
      'hem',
      'door',
      'over',
      'te',
      'om',
      'op',
      'dat',
      'die',
      'met',
      'als',
      'geen',
      'altijd',
      'nieuwe',
    ]),
    sharedWords: new Set(['de', 'en', 'in', 'is', 'ik', 'je', 'we', 'ze', 'er', 'of', 'nu', 'al', 'zo', 'dan']),
    commonCharsRe: /[ëïéèêîôüäö]/g,
    trigrams: ['ijk', 'aan', 'een', 'het', 'van', 'oor', 'ver', 'ing', 'sch', 'hei', 'den', 'ten', 'nie', 'iet', 'zij', 'aar', 'eer', 'oog'],
    affixPatterns: [/^[a-zëïéèêîôü]{3,}(?:heid|heden|lijk|lijke|ing|ingen|schap|loos|baar|atie)$/],
  },
  sv: {
    strongWords: new Set([
      'och',
      'att',
      'det',
      'som',
      'ett',
      'är',
      'på',
      'för',
      'med',
      'av',
      'till',
      'från',
      'inte',
      'men',
      'den',
      'han',
      'hon',
      'har',
      'hade',
      'kan',
      'kunde',
      'ska',
      'skulle',
      'eller',
      'här',
      'där',
      'också',
      'mycket',
      'alla',
      'allt',
      'när',
      'hur',
      'varför',
      'efter',
      'under',
      'mellan',
      'genom',
      'utan',
      'över',
      'vid',
      'hos',
      'mot',
      'blir',
      'blev',
      'vara',
      'varit',
      'finns',
      'fanns',
      'denna',
      'detta',
      'dessa',
      'deras',
      'vår',
      'våra',
      'bara',
      'redan',
      'sedan',
      'alltid',
      'aldrig',
      'många',
      'någon',
      'något',
      'några',
      'själv',
      'andra',
      'nya',
      'första',
    ]),
    sharedWords: new Set(['en', 'i', 'om', 'de', 'vi', 'ni', 'du', 'jag', 'var', 'man', 'nu', 'så', 'då', 'ut', 'in']),
    uniqueCharsRe: /[åÅ]/g,
    commonCharsRe: /[äöÄÖ]/g,
    trigrams: ['och', 'att', 'för', 'det', 'som', 'ing', 'ska', 'med', 'til', 'ill', 'frå', 'int', 'nte', 'het', 'lig', 'ade', 'nde', 'ell'],
    affixPatterns: [/^[a-zåäö]{3,}(?:het|heten|lig|liga|ligt|ning|ningen|else|arna|erna)$/],
  },
  pl: {
    strongWords: new Set([
      'nie',
      'się',
      'jest',
      'są',
      'że',
      'jak',
      'ale',
      'dla',
      'przez',
      'oraz',
      'który',
      'która',
      'które',
      'którzy',
      'może',
      'tylko',
      'bardzo',
      'będzie',
      'być',
      'był',
      'była',
      'było',
      'były',
      'tego',
      'tej',
      'tym',
      'tych',
      'jako',
      'przed',
      'między',
      'podczas',
      'gdy',
      'jeśli',
      'jeżeli',
      'ponieważ',
      'wszystkie',
      'wszystko',
      'można',
      'już',
      'jeszcze',
      'więc',
      'także',
      'również',
      'teraz',
      'tutaj',
      'gdzie',
      'kiedy',
      'dlaczego',
      'bardzo',
      'przy',
      'nad',
      'pod',
      'bez',
      'lub',
      'albo',
      'ani',
      'czy',
      'jego',
      'jej',
      'ich',
      'nasz',
      'nasza',
      'nasze',
      'ten',
      'ta',
      'to',
      'ci',
      'te',
      'co',
      'kto',
      'mają',
      'mieć',
      'został',
      'została',
    ]),
    sharedWords: new Set(['i', 'w', 'z', 'na', 'do', 'po', 'od', 'za', 'o', 'u', 'ze', 'we', 'a', 'ja', 'ty', 'my', 'wy']),
    uniqueCharsRe: /[ąćęłńśźżĄĆĘŁŃŚŹŻ]/g,
    commonCharsRe: /[óÓ]/g,
    trigrams: ['prz', 'nie', 'czy', 'ści', 'ego', 'ych', 'ają', 'uje', 'owa', 'wie', 'kie', 'rze', 'sze', 'cze', 'sta', 'jed', 'trz', 'dzi'],
    affixPatterns: [/^[a-ząćęłńśźżó]{3,}(?:ować|enie|anie|ość|ości|ego|emu|ych|ymi|ają)$/],
  },
  tr: {
    strongWords: new Set([
      've',
      'bir',
      'bu',
      'için',
      'ile',
      'olarak',
      'daha',
      'gibi',
      'ama',
      'ancak',
      'fakat',
      'çok',
      'var',
      'yok',
      'olan',
      'olanlar',
      'kadar',
      'sonra',
      'önce',
      'ben',
      'sen',
      'biz',
      'siz',
      'onlar',
      'değil',
      'mı',
      'mi',
      'mu',
      'mü',
      'üzere',
      'tarafından',
      'kendi',
      'böyle',
      'şöyle',
      'nasıl',
      'neden',
      'niçin',
      'hem',
      'veya',
      'her',
      'hiç',
      'şimdi',
      'burada',
      'orada',
      'şurada',
      'bunu',
      'buna',
      'bundan',
      'bunun',
      'şu',
      'şey',
      'zaman',
      'gün',
      'yeni',
      'büyük',
      'küçük',
      'diğer',
      'başka',
      'sadece',
      'yalnızca',
      'çünkü',
      'eğer',
      'bile',
      'artık',
      'hakkında',
      'arasında',
      'üzerinde',
      'karşı',
      'göre',
      'doğru',
    ]),
    sharedWords: new Set(['da', 'de', 'ki', 'o', 'en', 'ne', 'ya', 'az']),
    uniqueCharsRe: /[ğĞşŞıİ]/g,
    commonCharsRe: /[çöüÇÖÜ]/g,
    trigrams: ['lar', 'ler', 'yor', 'mak', 'mek', 'dır', 'dir', 'tır', 'tir', 'lık', 'lik', 'ola', 'ara', 'rak', 'iği', 'ığı', 'nde', 'nda'],
    affixPatterns: [/^[a-zçğıİöşü]{3,}(?:lar|ler|yor|iyor|ıyor|uyor|üyor|mak|mek|ması|mesi|lığı|liği|dır|dir)$/],
  },
  vi: {
    strongWords: new Set([
      'và',
      'của',
      'là',
      'có',
      'trong',
      'cho',
      'với',
      'được',
      'không',
      'một',
      'những',
      'các',
      'này',
      'đó',
      'khi',
      'để',
      'từ',
      'về',
      'trên',
      'như',
      'người',
      'đã',
      'sẽ',
      'cũng',
      'nhưng',
      'rất',
      'tại',
      'theo',
      'nếu',
      'vì',
      'tôi',
      'chúng',
      'bạn',
      'họ',
      'hoặc',
      'mà',
      'thì',
      'nên',
      'nhiều',
      'lại',
      'vào',
      'đến',
      'bằng',
      'còn',
      'đang',
      'phải',
      'nhất',
      'giữa',
      'trước',
      'sau',
      'dưới',
      'ngoài',
      'nào',
      'đây',
      'cả',
      'mỗi',
      'nhiều',
      'làm',
      'nói',
      'biết',
      'thể',
      'việc',
      'cách',
      'thời',
      'gian',
      'năm',
      'ngày',
      'nước',
      'mới',
    ]),
    sharedWords: new Set(['ra', 'hay', 'ba', 'hai', 'ta', 'em', 'anh', 'ai', 'gì', 'đi']),
    uniqueCharsRe:
      /[ăâêôơưđĂÂÊÔƠƯĐảãạắằẳẵặấầẩẫậéèẻẽẹếềểễệỉĩịỏõọốồổỗộớờởỡợủũụứừửữựỷỹỵẢÃẠẮẰẲẴẶẤẦẨẪẬẺẼẸẾỀỂỄỆỈĨỊỎÕỌỐỒỔỖỘỚỜỞỠỢỦŨỤỨỪỬỮỰỶỸỴ]/g,
    trigrams: ['ngư', 'nhữ', 'đượ', 'khô', 'tro', 'của', 'cho', 'với', 'như', 'ngà', 'này', 'chú', 'thể', 'trê', 'nhi', 'phả', 'tiế', 'việ'],
  },
  id: {
    strongWords: new Set([
      'yang',
      'dan',
      'di',
      'ke',
      'dari',
      'untuk',
      'dengan',
      'ini',
      'itu',
      'adalah',
      'pada',
      'tidak',
      'bisa',
      'dalam',
      'akan',
      'juga',
      'mereka',
      'kami',
      'kita',
      'atau',
      'sebagai',
      'tersebut',
      'sudah',
      'oleh',
      'karena',
      'dapat',
      'harus',
      'lebih',
      'saat',
      'tentang',
      'bahwa',
      'antara',
      'masih',
      'hanya',
      'sangat',
      'semua',
      'bila',
      'jika',
      'telah',
      'sedang',
      'secara',
      'namun',
      'setelah',
      'sebelum',
      'saja',
      'banyak',
      'besar',
      'kecil',
      'baru',
      'lama',
      'orang',
      'tahun',
      'hari',
      'waktu',
      'cara',
      'tempat',
      'bagian',
      'menjadi',
      'membuat',
      'memiliki',
      'melakukan',
      'menggunakan',
      'memberikan',
      'merupakan',
      'terjadi',
      'terhadap',
      'seperti',
      'ketika',
      'selain',
      'sampai',
      'hingga',
      'agar',
      'supaya',
      'tetapi',
      'tapi',
      'saya',
      'aku',
      'kamu',
      'anda',
      'dia',
      'belum',
      'pernah',
    ]),
    sharedWords: new Set(['ada', 'bukan', 'lagi', 'apa', 'siapa', 'mana', 'bawah', 'atas', 'luar', 'sama']),
    trigrams: ['ang', 'kan', 'ber', 'men', 'mem', 'per', 'nya', 'lah', 'ter', 'yan', 'dan', 'tid', 'dak', 'ada', 'ala', 'unt', 'tuk', 'eng'],
    affixPatterns: [/^(?:meng|men|mem|meny|ber|ter|per|pen|pem|se|ke)[a-z]{3,}$/, /^[a-z]{3,}(?:kan|nya|lah|kah)$/],
  },
};

function countMatches(text: string, re: RegExp): number {
  const matches = text.match(re);
  return matches ? matches.length : 0;
}

function tokenizeWords(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}']+/u)
    .map((w) => w.replace(/^'+|'+$/g, ''))
    .filter((w) => w.length > 0);
}

function detectNonLatinScript(
  text: string,
  totalLetters: number,
): DetectLanguageResultLike | null {
  const hiragana = countMatches(text, HIRAGANA_RE);
  const katakana = countMatches(text, KATAKANA_RE);
  const kana = hiragana + katakana;
  const han = countMatches(text, HAN_RE);
  const hangul = countMatches(text, HANGUL_RE);
  const arabic = countMatches(text, ARABIC_RE);
  const cyrillic = countMatches(text, CYRILLIC_RE);
  const greek = countMatches(text, GREEK_RE);
  const hebrew = countMatches(text, HEBREW_RE);
  const devanagari = countMatches(text, DEVANAGARI_RE);
  const thai = countMatches(text, THAI_RE);
  const latin = countMatches(text, LATIN_LETTER_RE);

  const cjkTotal = kana + han;
  const scriptBuckets: Array<{ script: string; count: number }> = [
    { script: 'cjk', count: cjkTotal },
    { script: 'hangul', count: hangul },
    { script: 'arabic', count: arabic },
    { script: 'cyrillic', count: cyrillic },
    { script: 'greek', count: greek },
    { script: 'hebrew', count: hebrew },
    { script: 'devanagari', count: devanagari },
    { script: 'thai', count: thai },
    { script: 'latin', count: latin },
  ].sort((a, b) => b.count - a.count);

  const top = scriptBuckets[0];
  if (!top || top.count === 0 || top.script === 'latin') {
    return null;
  }

  const ratio = top.count / Math.max(1, totalLetters);
  if (ratio < 0.4 && top.count < 10) {
    return null;
  }

  const percentage = Math.min(99, Math.max(55, Math.round(ratio * 100)));
  const isReliable = top.count >= 6 && ratio >= 0.5;

  switch (top.script) {
    case 'cjk': {
      // Any meaningful Hiragana/Katakana presence alongside Han indicates Japanese.
      if (kana >= 2 || (kana >= 1 && kana / Math.max(1, cjkTotal) >= 0.05)) {
        return {
          isReliable: isReliable || kana >= 3,
          languages: [{ language: 'ja', percentage }],
        };
      }
      const tradScore = countMatches(text, TRADITIONAL_HAN_DISTINCT_RE);
      const simpScore = countMatches(text, SIMPLIFIED_HAN_DISTINCT_RE);
      const zhTag = tradScore > simpScore ? 'zh-TW' : 'zh-CN';
      const altTag = zhTag === 'zh-TW' ? 'zh-CN' : 'zh-TW';
      const languages =
        percentage >= 95
          ? [{ language: zhTag, percentage }]
          : [
              { language: zhTag, percentage },
              { language: altTag, percentage: Math.max(1, 100 - percentage) },
            ];
      return {
        isReliable: han >= 4 && ratio >= 0.5,
        languages,
      };
    }

    case 'hangul':
      return { isReliable, languages: [{ language: 'ko', percentage }] };

    case 'arabic':
      return { isReliable, languages: [{ language: 'ar', percentage }] };

    case 'greek':
      return { isReliable, languages: [{ language: 'el', percentage }] };

    case 'hebrew':
      return { isReliable, languages: [{ language: 'he', percentage }] };

    case 'devanagari':
      return { isReliable, languages: [{ language: 'hi', percentage }] };

    case 'thai':
      return { isReliable, languages: [{ language: 'th', percentage }] };

    case 'cyrillic': {
      const ukChars = countMatches(text, UKRAINIAN_DISTINCT_CHARS_RE);
      const ruChars = countMatches(text, RUSSIAN_DISTINCT_CHARS_RE);
      const words = tokenizeWords(text);
      let ukWordHits = 0;
      let ruWordHits = 0;
      for (const w of words) {
        if (UKRAINIAN_WORDS.has(w)) ukWordHits += 1;
        if (RUSSIAN_WORDS.has(w)) ruWordHits += 1;
      }
      const ukScore = ukChars * 4 + ukWordHits * 3;
      const ruScore = ruChars * 4 + ruWordHits * 3;
      const primary = ukScore > ruScore ? 'uk' : 'ru';
      const secondary = primary === 'uk' ? 'ru' : 'uk';
      const gap = Math.abs(ukScore - ruScore);
      const primaryPct =
        gap > 0 ? Math.min(99, Math.max(70, Math.round(ratio * 100))) : Math.min(90, percentage);
      const secondaryPct = Math.max(0, percentage - primaryPct);
      return {
        isReliable: isReliable && (ukScore !== ruScore || cyrillic >= 10),
        languages:
          secondaryPct > 0
            ? [
                { language: primary, percentage: primaryPct },
                { language: secondary, percentage: secondaryPct },
              ]
            : [{ language: primary, percentage: primaryPct }],
      };
    }

    default:
      return null;
  }
}

function scoreLatinLanguages(
  text: string,
): Array<{ language: OfflineLatinLanguage; score: number }> {
  const lowerText = text.toLowerCase();
  const rawTokens = tokenizeWords(text);

  // Strip elision prefixes (e.g. French l'article, Italian dell'arte) into expanded tokens.
  const expandedTokens: string[] = [];
  const elisionHits: Record<OfflineLatinLanguage, number> = {
    en: 0,
    es: 0,
    fr: 0,
    de: 0,
    pt: 0,
    it: 0,
    nl: 0,
    sv: 0,
    pl: 0,
    tr: 0,
    vi: 0,
    id: 0,
  };

  for (const tok of rawTokens) {
    let matchedElision = false;
    for (const lang of ['fr', 'it'] as const) {
      const prefixes = LATIN_PROFILES[lang].elisionPrefixes;
      if (!prefixes) continue;
      for (const prefix of prefixes) {
        if (tok.startsWith(prefix) && tok.length > prefix.length) {
          elisionHits[lang] += 1;
          expandedTokens.push(tok.slice(prefix.length));
          matchedElision = true;
          break;
        }
      }
      if (matchedElision) break;
    }
    expandedTokens.push(tok);
  }

  const results: Array<{ language: OfflineLatinLanguage; score: number }> = [];

  const allLangs = Object.keys(LATIN_PROFILES) as OfflineLatinLanguage[];
  for (const lang of allLangs) {
    const profile = LATIN_PROFILES[lang];
    let score = 0;

    // 1. Unique & characteristic diacritics
    if (profile.uniqueCharsRe) {
      const uniqueCount = countMatches(text, profile.uniqueCharsRe);
      score += uniqueCount * 5.0;
    }
    if (profile.commonCharsRe) {
      const commonCount = countMatches(text, profile.commonCharsRe);
      score += Math.min(commonCount * 1.4, 24);
    }

    // 2. Elision bonus (French / Italian)
    score += elisionHits[lang] * 3.0;

    // 3. Stopwords & morphology affixes
    for (const tok of expandedTokens) {
      if (profile.strongWords.has(tok)) {
        score += 3.6;
      } else if (profile.sharedWords.has(tok)) {
        score += 0.9;
      }

      if (profile.affixPatterns) {
        for (const pat of profile.affixPatterns) {
          if (pat.test(tok)) {
            score += 1.4;
            break;
          }
        }
      }
    }

    // 4. Trigram frequency matching
    let trigramScore = 0;
    for (const tri of profile.trigrams) {
      let idx = lowerText.indexOf(tri);
      let hits = 0;
      while (idx !== -1 && hits < 8) {
        hits += 1;
        idx = lowerText.indexOf(tri, idx + 1);
      }
      trigramScore += hits * 0.65;
    }
    score += trigramScore;

    // 5. Small disambiguation guards for tricky pairs:
    // Vietnamese relies heavily on diacritics vs short syllables; non-Vietnamese shouldn't outrank on shared 2-letter tokens
    if (lang === 'en') {
      // Penalize English slightly when heavy non-ASCII Latin diacritics appear
      const nonAsciiLatin = countMatches(
        text,
        /[àáâãäåæçèéêëìíîïðñòóôõöøùúûüýþÿąćęłńśźżğışăơưđ]/gi,
      );
      if (nonAsciiLatin > Math.max(2, expandedTokens.length * 0.25)) {
        score *= 0.65;
      }
    }

    if (lang === 'id') {
      // Indonesian rarely contains Latin diacritics
      const diacritics = countMatches(
        text,
        /[àáâãäåæçèéêëìíîïñòóôõöøùúûüýÿąćęłńśźżğışăơưđ]/gi,
      );
      if (diacritics > 1) {
        score *= 0.5;
      }
    }

    results.push({ language: lang, score });
  }

  results.sort((a, b) => b.score - a.score);
  return results;
}

/**
 * Pure TypeScript offline language detector matching `DetectLanguageFn` semantics
 * for standalone desktop environments outside Chrome MV3.
 */
export async function detectLanguageOffline(
  text: string,
): Promise<DetectLanguageResultLike> {
  if (typeof text !== 'string') {
    return { isReliable: false, languages: [] };
  }

  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return { isReliable: false, languages: [] };
  }

  const totalLetters = countMatches(trimmed, ANY_LETTER_RE);
  if (totalLetters < 3) {
    return { isReliable: false, languages: [] };
  }

  // 1. Check non-Latin scripts first
  const nonLatin = detectNonLatinScript(trimmed, totalLetters);
  if (nonLatin) {
    return nonLatin;
  }

  // 2. Score Latin-script languages
  const latinLetters = countMatches(trimmed, LATIN_LETTER_RE);
  if (latinLetters < 6) {
    return { isReliable: false, languages: [] };
  }

  const ranked = scoreLatinLanguages(trimmed);
  const top = ranked[0];
  const second = ranked[1];

  if (!top || top.score < 2.5) {
    return { isReliable: false, languages: [] };
  }

  const runnerScore = second ? second.score : 0;
  const topThreeSum = ranked
    .slice(0, 3)
    .reduce((sum, item) => sum + Math.max(0, item.score), 0);

  // Convert score dominance into chrome.i18n-style percentage (0..100)
  const dominance =
    topThreeSum > 0 ? top.score / topThreeSum : 1;
  const gapRatio =
    top.score > 0 ? (top.score - runnerScore) / top.score : 0;

  let topPct = Math.round(dominance * 100);
  if (gapRatio >= 0.45 && top.score >= 8) {
    topPct = Math.max(topPct, 85);
  } else if (gapRatio >= 0.3 && top.score >= 5) {
    topPct = Math.max(topPct, 74);
  } else if (gapRatio >= 0.2 && top.score >= 4) {
    topPct = Math.max(topPct, 65);
  }
  topPct = Math.min(99, Math.max(1, topPct));

  const remainingPct = 100 - topPct;
  const languages: Array<{ language: string; percentage: number }> = [
    { language: top.language, percentage: topPct },
  ];

  if (second && second.score > 0 && remainingPct > 0) {
    const secondPct = Math.max(
      1,
      Math.min(remainingPct, Math.round((second.score / (second.score + (ranked[2]?.score ?? 0) || 1)) * remainingPct)),
    );
    languages.push({ language: second.language, percentage: secondPct });
  }

  const words = tokenizeWords(trimmed);
  const isReliable =
    topPct >= 62 &&
    gapRatio >= 0.18 &&
    (latinLetters >= 18 || (words.length >= 3 && top.score >= 6));

  return {
    isReliable,
    languages,
  };
}
