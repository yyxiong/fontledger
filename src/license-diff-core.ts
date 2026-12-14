import { sha256 } from './util.js';
import type { LicenseChangeTypeValue, LicenseDiffReport } from './license-diff-schema.js';

export const ALL_DIMENSIONS = [
  'commercial_website',
  'logo_branding',
  'mobile_app',
  'desktop_software',
  'print',
  'merchandise',
  'video',
  'template',
  'modification',
  'redistribution',
  'standalone_resale',
] as const;

export type Dimension = (typeof ALL_DIMENSIONS)[number];

export const CHANGE_TYPES = [
  'license_replaced',
  'restriction_added',
  'restriction_removed',
  'obligation_added',
  'obligation_removed',
  'scope_expanded',
  'scope_reduced',
  'copyright_notice_changed',
  'attribution_changed',
  'redistribution_changed',
  'modification_changed',
  'commercial_use_changed',
  'embedding_changed',
  'termination_changed',
  'warranty_liability_changed',
  'patent_trademark_changed',
  'definitions_changed',
  'other_text_change',
] as const;

type ChangeType = (typeof CHANGE_TYPES)[number];

export interface SentenceDiff {
  kind: 'unchanged' | 'added' | 'removed' | 'modified';
  beforeIndex: number | null;
  afterIndex: number | null;
  beforeText: string | null;
  afterText: string | null;
  similarity: number;
}

export interface ParagraphDiff {
  id: string;
  kind: 'unchanged' | 'added' | 'removed' | 'modified';
  beforeIndex: number | null;
  afterIndex: number | null;
  similarity: number;
  beforeText: string | null;
  afterText: string | null;
  sentenceCountBefore: number;
  sentenceCountAfter: number;
  sentences: SentenceDiff[];
}

export interface ClassifiedChange {
  id: string;
  kind: 'added' | 'removed' | 'modified';
  paragraphId: string;
  beforeParagraphIndex: number | null;
  afterParagraphIndex: number | null;
  beforeSentenceIndex: number | null;
  afterSentenceIndex: number | null;
  beforeText: string | null;
  afterText: string | null;
  similarity: number;
  changeTypes: ChangeType[];
  affectedDimensions: Dimension[];
  signals: string[];
}

export interface LicenseTextDiffCore {
  identical: boolean;
  formattingOnly: boolean;
  changeTypes: ChangeType[];
  affectedDimensions: Dimension[];
  summary: LicenseDiffReport['summary'];
  paragraphs: ParagraphDiff[];
  changes: ClassifiedChange[];
}

export function normalizeLicenseText(raw: string): string {
  const normalized = raw
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .replace(/\u00a0/g, ' ')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return normalized ? `${normalized}\n` : '';
}

// 仅折叠排版差异（换行、空白、引号/破折号形态），不改变词序与大小写。
export function canonicalizeLicenseText(raw: string): string {
  return normalizeLicenseText(raw)
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
}

function splitBlock(block: string): string[] {
  const lines = block
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const paragraphs: string[] = [];
  let current: string[] = [];
  for (const line of lines) {
    if (/^(?:\d+(?:\.\d+)*[.)]|[A-Z][.)])\s+/.test(line) && current.length > 0) {
      paragraphs.push(current.join(' ').replace(/\s+/g, ' ').trim());
      current = [];
    }
    current.push(line);
  }
  if (current.length > 0) paragraphs.push(current.join(' ').replace(/\s+/g, ' ').trim());
  return paragraphs.filter(Boolean);
}

export function splitLicenseParagraphs(raw: string): string[] {
  const normalized = normalizeLicenseText(raw);
  if (!normalized.trim()) return [];
  return normalized
    .trim()
    .split(/\n\s*\n/)
    .flatMap((block) => splitBlock(block));
}

const SENTENCE_ABBREVIATIONS = new Set([
  'e.g',
  'i.e',
  'etc',
  'inc',
  'ltd',
  'co',
  'corp',
  'no',
  'nos',
  'vs',
  'v',
  'mr',
  'mrs',
  'ms',
  'dr',
  'prof',
  'sec',
  'secs',
  'art',
  'arts',
  'cl',
  'para',
  'p',
  'pp',
  'vol',
  'ch',
  'st',
  'u.s',
  'u.k',
  'e.u',
  'al',
  'cf',
  'ed',
  'eds',
  'fig',
  'figs',
  'approx',
  'dept',
  'est',
  'jr',
  'sr',
]);

export function splitLicenseSentences(paragraph: string): string[] {
  const text = paragraph.replace(/\s+/g, ' ').trim();
  if (!text) return [];
  const sentences: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch !== '.' && ch !== '!' && ch !== '?') continue;
    let end = i + 1;
    while (end < text.length && /["'”’)\]]/.test(text[end])) end++;
    if (end >= text.length) continue;
    if (!/\s/.test(text[end])) continue;
    let next = end;
    while (next < text.length && /\s/.test(text[next])) next++;
    if (next >= text.length) continue;
    const after = text[next];
    if (ch === '.' && /[a-z0-9]/.test(after)) continue;
    const before = text.slice(start, i + 1);
    if (ch === '.') {
      const token = (before.match(/([A-Za-z][A-Za-z.]*|[0-9]+)$/)?.[1] ?? '').toLowerCase();
      if (SENTENCE_ABBREVIATIONS.has(token)) continue;
      if (/^[0-9]+$/.test(token) && /^(?:\d+(?:\.\d+)*[.)]|[A-Z][.)])$/.test(before.trim())) continue;
      if (/^[a-z]$/.test(token)) continue;
      if (/(?:https?:\/\/|www\.)\S+$/i.test(text.slice(start, i + 1))) continue;
      if (/(?:^|\s)[A-Z]\.$/.test(before)) continue;
    }
    const sentence = text.slice(start, end).trim();
    if (sentence) sentences.push(sentence);
    start = next;
    i = next - 1;
  }
  const tail = text.slice(start).trim();
  if (tail) sentences.push(tail);
  return sentences;
}

function words(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

export function textSimilarity(a: string, b: string): number {
  const left = new Set(words(a));
  const right = new Set(words(b));
  if (left.size === 0 && right.size === 0) return 1;
  if (left.size === 0 || right.size === 0) return 0;
  let overlap = 0;
  for (const word of left) {
    if (right.has(word)) overlap++;
  }
  return (2 * overlap) / (left.size + right.size);
}

function round4(value: number): number {
  return Math.round(Math.max(0, Math.min(1, value)) * 10000) / 10000;
}

function lcsPairs(a: string[], b: string[]): Array<[number, number]> {
  const m = a.length;
  const n = b.length;
  const dp: Uint32Array[] = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j]
        ? dp[i + 1][j + 1] + 1
        : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const pairs: Array<[number, number]> = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      pairs.push([i, j]);
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      i++;
    } else {
      j++;
    }
  }
  return pairs;
}

function pairGap(
  oldTexts: string[],
  newTexts: string[],
  threshold: number,
): Array<[number, number]> {
  const m = oldTexts.length;
  const n = newTexts.length;
  if (m === 0 || n === 0) return [];
  const minScore = Math.round(threshold * 10000);
  const sims: number[][] = Array.from({ length: m }, (_, i) =>
    Array.from({ length: n }, (_, j) => Math.round(textSimilarity(oldTexts[i], newTexts[j]) * 10000)),
  );
  const dp: Int32Array[] = Array.from({ length: m + 1 }, () => new Int32Array(n + 1));
  const choice: Uint8Array[] = Array.from({ length: m + 1 }, () => new Uint8Array(n + 1));
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      let best = dp[i - 1][j];
      let pick = 1; // skip old
      if (dp[i][j - 1] > best) {
        best = dp[i][j - 1];
        pick = 2; // skip new
      }
      const sim = sims[i - 1][j - 1];
      if (sim >= minScore && dp[i - 1][j - 1] + sim > best) {
        best = dp[i - 1][j - 1] + sim;
        pick = 3; // pair
      }
      dp[i][j] = best;
      choice[i][j] = pick;
    }
  }
  const pairs: Array<[number, number]> = [];
  let i = m;
  let j = n;
  while (i > 0 && j > 0) {
    const pick = choice[i][j];
    if (pick === 3) {
      pairs.push([i - 1, j - 1]);
      i--;
      j--;
    } else if (pick === 2) {
      j--;
    } else {
      i--;
    }
  }
  return pairs.reverse();
}

function alignSequences(
  oldTexts: string[],
  newTexts: string[],
  options: { key?: (text: string) => string; threshold: number },
): Array<{ kind: 'unchanged' | 'added' | 'removed' | 'modified'; oldIndex: number | null; newIndex: number | null }> {
  const key = options.key ?? canonicalizeLicenseText;
  const oldKeys = oldTexts.map(key);
  const newKeys = newTexts.map(key);
  const exact = lcsPairs(oldKeys, newKeys);
  const result: Array<{
    kind: 'unchanged' | 'added' | 'removed' | 'modified';
    oldIndex: number | null;
    newIndex: number | null;
  }> = [];
  let oldCursor = 0;
  let newCursor = 0;

  const emitGap = (oldEnd: number, newEnd: number): void => {
    const oldRange = Array.from({ length: oldEnd - oldCursor }, (_, i) => oldCursor + i);
    const newRange = Array.from({ length: newEnd - newCursor }, (_, i) => newCursor + i);
    const pairs = pairGap(
      oldRange.map((index) => oldTexts[index]),
      newRange.map((index) => newTexts[index]),
      options.threshold,
    );
    let oi = 0;
    let ni = 0;
    for (const [pi, pj] of pairs) {
      while (oi < pi) {
        result.push({ kind: 'removed', oldIndex: oldRange[oi], newIndex: null });
        oi++;
      }
      while (ni < pj) {
        result.push({ kind: 'added', oldIndex: null, newIndex: newRange[ni] });
        ni++;
      }
      result.push({ kind: 'modified', oldIndex: oldRange[pi], newIndex: newRange[pj] });
      oi = pi + 1;
      ni = pj + 1;
    }
    while (oi < oldRange.length) {
      result.push({ kind: 'removed', oldIndex: oldRange[oi], newIndex: null });
      oi++;
    }
    while (ni < newRange.length) {
      result.push({ kind: 'added', oldIndex: null, newIndex: newRange[ni] });
      ni++;
    }
  };

  for (const [matchOld, matchNew] of exact) {
    emitGap(matchOld, matchNew);
    result.push({ kind: 'unchanged', oldIndex: matchOld, newIndex: matchNew });
    oldCursor = matchOld + 1;
    newCursor = matchNew + 1;
  }
  emitGap(oldTexts.length, newTexts.length);
  return result;
}

// ---------- classification ----------

const RESTRICTION_RE = /\b(?:may not|shall not|must not|cannot|can't|can not|not permitted|not allowed|prohibit(?:ed|s|ing)?|forbid(?:den|s|ding)?|no (?:one|person|party) (?:may|shall)|no right|without (?:the )?(?:prior )?(?:written )?(?:permission|consent)|only (?:if|for|when|to the extent)|restrict(?:ed|s|ion)?)\b/i;
const RESTRICTION_GLOBAL_RE = new RegExp(RESTRICTION_RE.source, 'gi');
const OBLIGATION_RE = /\b(?:must|shall|required?|requires?|agree(?:s|d)? to|obligat(?:ed|ion|ions)|provided that|subject to|unless|undertake(?:s)?|responsible for|covenant(?:s)?)\b/i;
const PERMISSION_RE = /\b(?:may|permitted|permission|allowed|grant(?:ed|s)?|right to|free to|authorized|license to|without limitation|any purpose|including but not limited to|unrestricted)\b/i;
const COPYRIGHT_RE = /\b(?:copyright|\(c\)|©|all rights reserved|copyright holder|copyright owner)\b/i;
const COPYRIGHT_LINE_RE = /^\s*(?:copyright\b|\(c\)|©)/i;

const ATTRIBUTION_RE = /\b(?:attribution|acknowledg(?:e|ement|ment)|credit|notices?|copyright notice|license notice|include (?:this|the) (?:copyright|license)|give credit)\b/i;
const RFN_RE = /\breserved font names?\b|\brfn\b/i;
const REDISTRIBUTION_RE = /\b(?:redistribut(?:e|ed|ing|ion)|distribut(?:e|ed|ing|ion)|sub-?licens(?:e|ed|ing)|cop(?:y|ies|ying)|bundl(?:e|ed|ing)|convey(?:ed|ing)?|shar(?:e|ed|ing)|accompany)\b/i;
const MODIFICATION_RE = /\b(?:modif(?:y|ied|ication|ications|ying)|derivatives?|adapt(?:ation|ed|s)?|transform(?:ation|ed|s)?|renam(?:e|ed|ing)|alter(?:ed|ation)?|edit(?:ed|ing)?|subset(?:ting)?)\b/i;
const COMMERCIAL_RE = /\b(?:commercial(?:ly)?|business|sell(?:s|ing)?|sold|sales?|resell(?:ing)?|resale|monetary|fees?|charg(?:e|es|ing)|prices?|profit|revenue)\b/i;
const EMBEDDING_RE = /\b(?:embed(?:ded|ding)?|web ?fonts?|@font-face|font-face|applications?|software|programs?|executables?|install(?:ed|ation)?|electronic|digital|servers?|web ?sites?|web ?pages?|online|internet|mobile|ios|android|computers?|desktop)\b/i;
const TERMINATION_RE = /\b(?:terminat(?:e|ed|es|ion|ing)|breach(?:ed|es|ing)?|cure[ds]?|revoke[ds]?|rescind(?:ed|s|ing)?)\b/i;
const WARRANTY_RE = /\b(?:warrant(?:y|ies|s)?|merchantability|fitness for a particular purpose|liabilit(?:y|ies)|damages|indemnif(?:y|ication|ied)|as is|disclaim(?:er|s|ed)?)\b/i;
const PATENT_TRADEMARK_RE = /\b(?:patents?|trademarks?|trade names?|service marks?|logos?|brands?|endors(?:e|ement|ing)|promotional)\b/i;
const DEFINITIONS_RE = /\b(?:means|defined as|for purposes of this|definitions?)\b/i;
const CONTENT_RE = /\b(?:font(?:s)?|fonts? software|typefaces?|licensed material|materials?|work|use[ds]?|using)\b/i;

function countMatches(pattern: RegExp, text: string): number {
  const re = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`);
  return [...text.matchAll(re)].length;
}

function hasRestriction(text: string): boolean {
  return RESTRICTION_RE.test(text);
}

function withoutRestrictionPhrases(text: string): string {
  return text.replace(new RegExp(RESTRICTION_GLOBAL_RE.source, 'gi'), ' ');
}

function hasObligation(text: string): boolean {
  return OBLIGATION_RE.test(withoutRestrictionPhrases(text));
}

function hasPermission(text: string): boolean {
  return PERMISSION_RE.test(withoutRestrictionPhrases(text));
}

function countObligations(text: string): number {
  return countMatches(OBLIGATION_RE, withoutRestrictionPhrases(text));
}

function countPermissions(text: string): number {
  return countMatches(PERMISSION_RE, withoutRestrictionPhrases(text));
}

const LICENSE_MARKERS: Array<[string, RegExp]> = [
  ['OFL', /\bSIL Open Font License\b|\bOpen Font License\b|\bOFL-?1\.[01]\b/i],
  ['Apache-2.0', /\bApache License\b|\bApache-2\.0\b/i],
  ['GPL', /\bGNU (?:Affero |Lesser )?General Public License\b|\b[AL]?GPL-?[23]\.[01]\b/i],
  ['MIT', /\bMIT License\b|\bPermission is hereby granted, free of charge\b/i],
  ['BSD', /\bBSD [23]-Clause\b|\bRedistribution and use in source and binary forms\b/i],
  ['UFL', /\bUbuntu Font License\b|\bUFL-1\.0\b/i],
  ['CC-BY-SA', /\bCreative Commons Attribution-ShareAlike\b|\bCC BY-SA\b/i],
  ['CC-BY', /\bCreative Commons Attribution\b|\bCC BY\b/i],
  ['MPL', /\bMozilla Public License\b|\bMPL-?[12]\.[01]\b/i],
  ['ISC', /\bISC License\b/i],
  ['Bitstream-Vera', /\bBitstream Vera Fonts\b/i],
  ['IPA', /\bIPA Font License\b/i],
];

export function detectLicenseMarkers(text: string): string[] {
  return LICENSE_MARKERS.filter(([, pattern]) => pattern.test(text)).map(([name]) => name);
}

interface DimensionSignal {
  label: string;
  pattern: RegExp;
}

const DIMENSION_SIGNALS: Record<Dimension, DimensionSignal[]> = {
  commercial_website: [
    { label: 'website', pattern: /\bweb ?sites?\b/i },
    { label: 'webpage', pattern: /\bweb ?pages?\b/i },
    { label: 'webfont', pattern: /\bweb ?fonts?\b/i },
    { label: 'font-face', pattern: /@font-face|font-face/i },
    { label: 'online', pattern: /\bonline\b/i },
    { label: 'internet', pattern: /\binternet\b/i },
    { label: 'server', pattern: /\bservers?\b/i },
    { label: 'hosting', pattern: /\bhosting\b/i },
    { label: 'saas', pattern: /\bsaas\b|\bsoftware as a service\b/i },
  ],
  logo_branding: [
    { label: 'logo', pattern: /\blogos?\b/i },
    { label: 'branding', pattern: /\bbrand(?:ing|s|ed)?\b/i },
    { label: 'trademark', pattern: /\btrademarks?\b/i },
    { label: 'trade name', pattern: /\btrade names?\b/i },
    { label: 'service mark', pattern: /\bservice marks?\b/i },
    { label: 'corporate identity', pattern: /\bcorporate identity\b/i },
  ],
  mobile_app: [
    { label: 'mobile', pattern: /\bmobile\b/i },
    { label: 'ios', pattern: /\bios\b/i },
    { label: 'android', pattern: /\bandroid\b/i },
    { label: 'app store', pattern: /\bapp store\b/i },
    { label: 'phone', pattern: /\bphone\b/i },
    { label: 'tablet', pattern: /\btablet\b/i },
  ],
  desktop_software: [
    { label: 'desktop', pattern: /\bdesktop\b/i },
    { label: 'software', pattern: /\bsoftware\b/i },
    { label: 'computer', pattern: /\bcomputers?\b/i },
    { label: 'executable', pattern: /\bexecutables?\b/i },
    { label: 'program', pattern: /\bprograms?\b/i },
    { label: 'operating system', pattern: /\boperating systems?\b/i },
    { label: 'application', pattern: /\bapplications?\b/i },
    { label: 'install', pattern: /\binstall(?:ed|ation)?\b/i },
  ],
  print: [
    { label: 'print', pattern: /\bprint(?:ed|ing)?\b/i },
    { label: 'publication', pattern: /\bpublications?\b/i },
    { label: 'book', pattern: /\bbooks?\b/i },
    { label: 'magazine', pattern: /\bmagazines?\b/i },
    { label: 'newspaper', pattern: /\bnewspapers?\b/i },
    { label: 'packaging', pattern: /\bpackaging\b/i },
    { label: 'poster', pattern: /\bposters?\b/i },
    { label: 'brochure', pattern: /\bbrochures?\b/i },
    { label: 'document', pattern: /\bdocuments?\b/i },
  ],
  merchandise: [
    { label: 'merchandise', pattern: /\bmerchandise\b/i },
    { label: 'merch', pattern: /\bmerch\b/i },
    { label: 't-shirt', pattern: /\bt-?shirts?\b/i },
    { label: 'apparel', pattern: /\bapparel\b/i },
    { label: 'goods', pattern: /\bgoods\b/i },
    { label: 'mug', pattern: /\bmugs?\b/i },
    { label: 'toy', pattern: /\btoys?\b/i },
    { label: 'physical product', pattern: /\bphysical products?\b/i },
  ],
  video: [
    { label: 'video', pattern: /\bvideos?\b/i },
    { label: 'film', pattern: /\bfilms?\b/i },
    { label: 'movie', pattern: /\bmovies?\b/i },
    { label: 'motion picture', pattern: /\bmotion pictures?\b/i },
    { label: 'broadcast', pattern: /\bbroadcast(?:ing|s)?\b/i },
    { label: 'television', pattern: /\btelevisions?\b/i },
    { label: 'streaming', pattern: /\bstreaming\b/i },
    { label: 'youtube', pattern: /\byoutube\b/i },
  ],
  template: [
    { label: 'template', pattern: /\btemplates?\b/i },
    { label: 'theme', pattern: /\bthemes?\b/i },
    { label: 'website builder', pattern: /\bwebsite builders?\b/i },
    { label: 'generator', pattern: /\bgenerators?\b/i },
    { label: 'saas', pattern: /\bsoftware as a service\b|\bsaas\b/i },
    { label: 'end product', pattern: /\bend products?\b/i },
    { label: 'multiple end users', pattern: /\bmultiple end users\b/i },
  ],
  modification: [
    { label: 'modify', pattern: /\bmodif(?:y|ied|ication|ications|ying)\b/i },
    { label: 'derivative', pattern: /\bderivatives?\b/i },
    { label: 'adapt', pattern: /\badapt(?:ation|ed|s)?\b/i },
    { label: 'transform', pattern: /\btransform(?:ation|ed|s)?\b/i },
    { label: 'rename', pattern: /\brenam(?:e|ed|ing)\b/i },
    { label: 'alter', pattern: /\balter(?:ed|ation)?\b/i },
    { label: 'edit', pattern: /\bedit(?:ed|ing)?\b/i },
    { label: 'subset', pattern: /\bsubset(?:ting)?\b/i },
    { label: 'reserved font name', pattern: /\breserved font names?\b|\brfn\b/i },
  ],
  redistribution: [
    { label: 'redistribute', pattern: /\bredistribut(?:e|ed|ing|ion)\b/i },
    { label: 'distribute', pattern: /\bdistribut(?:e|ed|ing|ion)\b/i },
    { label: 'sublicense', pattern: /\bsub-?licens(?:e|ed|ing)?\b/i },
    { label: 'copy', pattern: /\bcop(?:y|ies|ying)\b/i },
    { label: 'bundle', pattern: /\bbundl(?:e|ed|ing)\b/i },
    { label: 'convey', pattern: /\bconvey(?:ed|ing)?\b/i },
    { label: 'share', pattern: /\bshar(?:e|ed|ing)\b/i },
    { label: 'accompany', pattern: /\baccompany\b/i },
    { label: 'embed', pattern: /\bembed(?:ded|ding)?\b/i },
  ],
  standalone_resale: [
    { label: 'sell', pattern: /\bsell(?:s|ing)?\b/i },
    { label: 'sold', pattern: /\bsold\b/i },
    { label: 'sale', pattern: /\bsales?\b/i },
    { label: 'resell', pattern: /\bresell(?:ing)?\b/i },
    { label: 'resale', pattern: /\bresale\b/i },
    { label: 'by itself', pattern: /\bby itself\b/i },
    { label: 'on its own', pattern: /\bon its own\b/i },
    { label: 'standalone', pattern: /\bstandalone\b/i },
    { label: 'separately', pattern: /\bseparately\b/i },
    { label: 'monetary', pattern: /\bmonetary\b/i },
    { label: 'fee', pattern: /\bfees?\b/i },
    { label: 'charge', pattern: /\bcharg(?:e|es|ing)\b/i },
    { label: 'price', pattern: /\bprices?\b/i },
  ],
};

const ATTRIBUTION_DEFAULT_DIMENSIONS: Dimension[] = [
  'template',
  'modification',
  'redistribution',
  'standalone_resale',
];

const COMMERCIAL_DIMENSIONS: Dimension[] = [
  'commercial_website',
  'logo_branding',
  'mobile_app',
  'desktop_software',
  'print',
  'merchandise',
  'video',
  'template',
  'standalone_resale',
];

function sortChangeTypes(types: Iterable<ChangeType>): ChangeType[] {
  const set = new Set(types);
  return CHANGE_TYPES.filter((type) => set.has(type));
}

function sortDimensions(values: Iterable<Dimension>): Dimension[] {
  const set = new Set(values);
  return ALL_DIMENSIONS.filter((dimension) => set.has(dimension));
}

function dimensionCleanText(text: string): string {
  return text.replace(/\bfont software\b/gi, 'font');
}

function classifyClause(
  kind: 'added' | 'removed' | 'modified',
  beforeText: string | null,
  afterText: string | null,
): { changeTypes: ChangeType[]; affectedDimensions: Dimension[]; signals: string[] } {
  const before = beforeText ?? '';
  const after = afterText ?? '';
  const primary = kind === 'removed' ? before : after;
  const combined = kind === 'modified' ? `${before}\n${after}` : primary;
  const types = new Set<ChangeType>();
  const signals = new Set<string>();

  const bR = hasRestriction(before);
  const aR = hasRestriction(after);
  const bO = hasObligation(before);
  const aO = hasObligation(after);
  const bP = hasPermission(before);
  const aP = hasPermission(after);

  if (kind === 'added') {
    if (aR) types.add('restriction_added');
    if (aO) types.add('obligation_added');
    if (aP) types.add('scope_expanded');
  } else if (kind === 'removed') {
    if (bR) types.add('restriction_removed');
    if (bO) types.add('obligation_removed');
    if (bP) types.add('scope_reduced');
  } else {
    const bRCount = countMatches(RESTRICTION_RE, before);
    const aRCount = countMatches(RESTRICTION_RE, after);
    const bOCount = countObligations(before);
    const aOCount = countObligations(after);
    const bPCount = countPermissions(before);
    const aPCount = countPermissions(after);
    if (aRCount > 0 && (bRCount === 0 || aRCount > bRCount)) types.add('restriction_added');
    if (bRCount > 0 && (aRCount === 0 || bRCount > aRCount)) types.add('restriction_removed');
    if (aOCount > 0 && (bOCount === 0 || aOCount > bOCount)) types.add('obligation_added');
    if (bOCount > 0 && (aOCount === 0 || bOCount > aOCount)) types.add('obligation_removed');
    if (aPCount > 0 && (bPCount === 0 || aPCount > bPCount)) types.add('scope_expanded');
    if (bPCount > 0 && (aPCount === 0 || bPCount > aPCount)) types.add('scope_reduced');
  }

  const isBareCopyright = (text: string): boolean =>
    COPYRIGHT_LINE_RE.test(text) &&
    !hasRestriction(text) &&
    !hasObligation(text) &&
    !hasPermission(text) &&
    !RFN_RE.test(text) &&
    !REDISTRIBUTION_RE.test(text) &&
    !MODIFICATION_RE.test(text) &&
    !COMMERCIAL_RE.test(text);

  const bareCopyrightChange =
    (kind === 'modified' && isBareCopyright(before) && isBareCopyright(after)) ||
    (kind !== 'modified' && isBareCopyright(primary));
  if (bareCopyrightChange && COPYRIGHT_RE.test(combined)) {
    types.add('copyright_notice_changed');
    types.add('attribution_changed');
    signals.add('copyright');
  }

  if (COPYRIGHT_RE.test(combined) && kind === 'modified' &&
      COPYRIGHT_LINE_RE.test(before) && COPYRIGHT_LINE_RE.test(after) &&
      !hasRestriction(before) && !hasRestriction(after) &&
      !hasObligation(before) && !hasObligation(after) &&
      !hasPermission(before) && !hasPermission(after)) {
    types.add('copyright_notice_changed');
    types.add('attribution_changed');
    signals.add('copyright');
  }

  if (ATTRIBUTION_RE.test(combined) && !types.has('attribution_changed')) {
    types.add('attribution_changed');
    signals.add('attribution');
  }
  if (RFN_RE.test(combined)) {
    types.add('attribution_changed');
    types.add('modification_changed');
    signals.add('reserved font name');
  }
  if (REDISTRIBUTION_RE.test(combined)) {
    types.add('redistribution_changed');
    signals.add('redistribution');
  }
  if (MODIFICATION_RE.test(combined)) {
    types.add('modification_changed');
    signals.add('modification');
  }
  if (COMMERCIAL_RE.test(combined)) {
    types.add('commercial_use_changed');
    signals.add('commercial');
  }
  if (EMBEDDING_RE.test(dimensionCleanText(combined))) {
    types.add('embedding_changed');
    signals.add('embedding');
  }
  if (TERMINATION_RE.test(combined)) {
    types.add('termination_changed');
    signals.add('termination');
  }
  if (WARRANTY_RE.test(combined)) {
    types.add('warranty_liability_changed');
    signals.add('warranty/liability');
  }
  if (PATENT_TRADEMARK_RE.test(combined)) {
    types.add('patent_trademark_changed');
    signals.add('patent/trademark');
  }
  if (DEFINITIONS_RE.test(combined)) {
    types.add('definitions_changed');
    signals.add('definitions');
  }

  if (types.size === 0) types.add('other_text_change');

  // 维度映射只陈述“文本涉及的使用维度”，不推断可以做/不可以做。
  const cleaned = dimensionCleanText(combined);
  const dims = new Set<Dimension>();
  for (const dimension of ALL_DIMENSIONS) {
    for (const signal of DIMENSION_SIGNALS[dimension]) {
      if (signal.pattern.test(cleaned)) {
        dims.add(dimension);
        signals.add(signal.label);
      }
    }
  }

  if (types.has('commercial_use_changed')) {
    // “commercial use” 等泛化措辞未点名具体载体时，列出所有商业使用维度供复核。
    const hasAnyCommercialSignal =
      !COMMERCIAL_RE.test(cleaned) ||
      (!/\bsell|\bsold|\bsales?\b|\bresell|\bresale\b|\bby itself\b|\bon its own\b|\bstandalone\b|\bseparately\b/i.test(cleaned));
    if (hasAnyCommercialSignal && dims.size === 0) {
      for (const dimension of COMMERCIAL_DIMENSIONS) dims.add(dimension);
      signals.add('commercial-use');
    }
  }

  if (
    (types.has('attribution_changed') || types.has('copyright_notice_changed')) &&
    dims.size === 0
  ) {
    for (const dimension of ATTRIBUTION_DEFAULT_DIMENSIONS) dims.add(dimension);
    signals.add('notice/attribution');
  }

  if (dims.size === 0) {
    const globalTypes: ChangeType[] = [
      'restriction_added',
      'restriction_removed',
      'obligation_added',
      'obligation_removed',
      'scope_expanded',
      'scope_reduced',
      'termination_changed',
      'warranty_liability_changed',
      'patent_trademark_changed',
      'definitions_changed',
      'other_text_change',
      'license_replaced',
    ];
    if (globalTypes.some((type) => types.has(type)) && CONTENT_RE.test(cleaned)) {
      for (const dimension of ALL_DIMENSIONS) dims.add(dimension);
      signals.add('broad-scope');
    }
  }

  return {
    changeTypes: sortChangeTypes(types),
    affectedDimensions: sortDimensions(dims),
    signals: [...signals].sort(),
  };
}

export interface LicenseClauseFacts {
  restrictionCount: number;
  obligationCount: number;
  permissionCount: number;
  copyright: boolean;
  attribution: boolean;
  reservedFontName: boolean;
  redistribution: boolean;
  modification: boolean;
  commercialUse: boolean;
  embedding: boolean;
  termination: boolean;
  warrantyLiability: boolean;
  patentTrademark: boolean;
  definitions: boolean;
}

export interface LicenseClauseAnalysis {
  facts: LicenseClauseFacts;
  changeTypes: LicenseChangeTypeValue[];
  affectedDimensions: Dimension[];
  signals: string[];
}

// 只提取“条款文本里出现了哪些信号”，供快照索引和版本 diff 复用；不做可/不可判断。
export function extractLicenseClauseFacts(text: string): LicenseClauseFacts {
  return {
    restrictionCount: countMatches(RESTRICTION_RE, text),
    obligationCount: countObligations(text),
    permissionCount: countPermissions(text),
    copyright: COPYRIGHT_RE.test(text),
    attribution: ATTRIBUTION_RE.test(text),
    reservedFontName: RFN_RE.test(text),
    redistribution: REDISTRIBUTION_RE.test(text),
    modification: MODIFICATION_RE.test(text),
    commercialUse: COMMERCIAL_RE.test(text),
    embedding: EMBEDDING_RE.test(dimensionCleanText(text)),
    termination: TERMINATION_RE.test(text),
    warrantyLiability: WARRANTY_RE.test(text),
    patentTrademark: PATENT_TRADEMARK_RE.test(text),
    definitions: DEFINITIONS_RE.test(text),
  };
}

export function analyzeLicenseClause(text: string): LicenseClauseAnalysis {
  const facts = extractLicenseClauseFacts(text);
  const classified = classifyClause('added', null, text);
  return {
    facts,
    changeTypes: classified.changeTypes,
    affectedDimensions: classified.affectedDimensions,
    signals: classified.signals,
  };
}

function makeSentenceDiff(
  entry: { kind: 'unchanged' | 'added' | 'removed' | 'modified'; oldIndex: number | null; newIndex: number | null },
  oldTexts: string[],
  newTexts: string[],
): SentenceDiff {
  const beforeText = entry.oldIndex === null ? null : oldTexts[entry.oldIndex];
  const afterText = entry.newIndex === null ? null : newTexts[entry.newIndex];
  let similarity = 0;
  if (entry.kind === 'unchanged') similarity = 1;
  else if (entry.kind === 'modified') similarity = round4(textSimilarity(beforeText ?? '', afterText ?? ''));
  return {
    kind: entry.kind,
    beforeIndex: entry.oldIndex,
    afterIndex: entry.newIndex,
    // 未变化的句子不重复输出全文；变更句保留前后文供复核。
    beforeText: entry.kind === 'unchanged' ? null : beforeText,
    afterText: entry.kind === 'unchanged' ? null : afterText,
    similarity,
  };
}

function buildParagraphBlock(
  kind: ParagraphDiff['kind'],
  beforeIndex: number | null,
  afterIndex: number | null,
  beforeParagraph: string | null,
  afterParagraph: string | null,
  beforeSentences: string[],
  afterSentences: string[],
  sentenceAlignment: Array<{
    kind: 'unchanged' | 'added' | 'removed' | 'modified';
    oldIndex: number | null;
    newIndex: number | null;
  }>,
): { paragraph: ParagraphDiff; rawChanges: Array<{ diff: SentenceDiff; paragraphId: string }> } {
  const beforeText = kind === 'unchanged' ? null : beforeParagraph;
  const afterText = kind === 'unchanged' ? null : afterParagraph;
  const id = `para_${sha256(
    JSON.stringify([kind, beforeIndex, afterIndex, beforeParagraph ?? '', afterParagraph ?? '']),
  ).slice(0, 12)}`;
  const sentences = sentenceAlignment.map((entry) =>
    makeSentenceDiff(entry, beforeSentences, afterSentences),
  );
  const paragraph: ParagraphDiff = {
    id,
    kind,
    beforeIndex,
    afterIndex,
    similarity:
      kind === 'unchanged'
        ? 1
        : kind === 'modified'
          ? round4(textSimilarity(beforeParagraph ?? '', afterParagraph ?? ''))
          : 0,
    beforeText,
    afterText,
    sentenceCountBefore: beforeSentences.length,
    sentenceCountAfter: afterSentences.length,
    sentences,
  };
  const rawChanges = sentences
    .filter((diff) => diff.kind !== 'unchanged')
    .map((diff) => ({ diff, paragraphId: id }));
  return { paragraph, rawChanges };
}

export function diffLicenseTexts(beforeRaw: string, afterRaw: string): LicenseTextDiffCore {
  const beforeNorm = normalizeLicenseText(beforeRaw);
  const afterNorm = normalizeLicenseText(afterRaw);
  const beforeCanonical = canonicalizeLicenseText(beforeRaw);
  const afterCanonical = canonicalizeLicenseText(afterRaw);
  const identical = beforeRaw === afterRaw;
  const formattingOnly = !identical && beforeCanonical === afterCanonical;

  const beforeParagraphs = splitLicenseParagraphs(beforeRaw);
  const afterParagraphs = splitLicenseParagraphs(afterRaw);
  const beforeSentenceCounts = beforeParagraphs.map((p) => splitLicenseSentences(p));
  const afterSentenceCounts = afterParagraphs.map((p) => splitLicenseSentences(p));
  const totalBeforeSentences = beforeSentenceCounts.reduce((sum, list) => sum + list.length, 0);
  const totalAfterSentences = afterSentenceCounts.reduce((sum, list) => sum + list.length, 0);

  if (identical || formattingOnly) {
    return {
      identical,
      formattingOnly,
      changeTypes: [],
      affectedDimensions: [],
      summary: {
        paragraphsBefore: beforeParagraphs.length,
        paragraphsAfter: afterParagraphs.length,
        paragraphsAdded: 0,
        paragraphsRemoved: 0,
        paragraphsModified: 0,
        paragraphsUnchanged: afterParagraphs.length,
        sentencesBefore: totalBeforeSentences,
        sentencesAfter: totalAfterSentences,
        sentencesAdded: 0,
        sentencesRemoved: 0,
        sentencesModified: 0,
        sentencesUnchanged: totalAfterSentences,
        changedClauses: 0,
        textSimilarity: 1,
        unchangedRatio: 1,
        substantiveChanges: false,
      },
      paragraphs: [],
      changes: [],
    };
  }

  const markersBefore = detectLicenseMarkers(beforeCanonical);
  const markersAfter = detectLicenseMarkers(afterCanonical);
  const disjointMarkers =
    markersBefore.length > 0 &&
    markersAfter.length > 0 &&
    markersBefore.every((marker) => !markersAfter.includes(marker));
  const overallSimilarity = round4(textSimilarity(beforeCanonical, afterCanonical));
  const licenseReplaced =
    disjointMarkers ||
    (overallSimilarity < 0.1 && beforeCanonical.length > 500 && afterCanonical.length > 500);

  const paragraphAlignment = alignSequences(beforeParagraphs, afterParagraphs, { threshold: 0.35 });
  const paragraphs: ParagraphDiff[] = [];
  const changes: ClassifiedChange[] = [];
  let unchangedChars = 0;

  for (const entry of paragraphAlignment) {
    if (entry.kind === 'unchanged') {
      const beforeP = entry.oldIndex === null ? '' : beforeParagraphs[entry.oldIndex];
      const afterP = entry.newIndex === null ? '' : afterParagraphs[entry.newIndex];
      unchangedChars += afterP.length;
      const { paragraph } = buildParagraphBlock(
        'unchanged',
        entry.oldIndex,
        entry.newIndex,
        beforeP,
        afterP,
        [],
        [],
        [],
      );
      paragraphs.push(paragraph);
      continue;
    }
    if (entry.kind === 'removed') {
      const beforeP = entry.oldIndex === null ? '' : beforeParagraphs[entry.oldIndex];
      const sentences = entry.oldIndex === null ? [] : beforeSentenceCounts[entry.oldIndex];
      const sentenceAlignment = sentences.map((_, index) => ({
        kind: 'removed' as const,
        oldIndex: index,
        newIndex: null,
      }));
      const { paragraph, rawChanges } = buildParagraphBlock(
        'removed',
        entry.oldIndex,
        null,
        beforeP,
        null,
        sentences,
        [],
        sentenceAlignment,
      );
      paragraphs.push(paragraph);
      for (const { diff } of rawChanges) {
        if (diff.kind === 'unchanged') continue;
        const cls = classifyClause(diff.kind, diff.beforeText, diff.afterText);
        const id = `chg_${sha256(
          JSON.stringify([paragraph.id, diff.kind, diff.beforeIndex, diff.afterIndex, diff.beforeText, diff.afterText]),
        ).slice(0, 16)}`;
        changes.push({
          id,
          kind: diff.kind,
          paragraphId: paragraph.id,
          beforeParagraphIndex: paragraph.beforeIndex,
          afterParagraphIndex: null,
          beforeSentenceIndex: diff.beforeIndex,
          afterSentenceIndex: null,
          beforeText: diff.beforeText,
          afterText: null,
          similarity: diff.similarity,
          ...cls,
        });
      }
      continue;
    }
    if (entry.kind === 'added') {
      const afterP = entry.newIndex === null ? '' : afterParagraphs[entry.newIndex];
      const sentences = entry.newIndex === null ? [] : afterSentenceCounts[entry.newIndex];
      const sentenceAlignment = sentences.map((_, index) => ({
        kind: 'added' as const,
        oldIndex: null,
        newIndex: index,
      }));
      const { paragraph, rawChanges } = buildParagraphBlock(
        'added',
        null,
        entry.newIndex,
        null,
        afterP,
        [],
        sentences,
        sentenceAlignment,
      );
      paragraphs.push(paragraph);
      for (const { diff } of rawChanges) {
        if (diff.kind === 'unchanged') continue;
        const cls = classifyClause(diff.kind, diff.beforeText, diff.afterText);
        const id = `chg_${sha256(
          JSON.stringify([paragraph.id, diff.kind, diff.beforeIndex, diff.afterIndex, diff.beforeText, diff.afterText]),
        ).slice(0, 16)}`;
        changes.push({
          id,
          kind: diff.kind,
          paragraphId: paragraph.id,
          beforeParagraphIndex: null,
          afterParagraphIndex: paragraph.afterIndex,
          beforeSentenceIndex: null,
          afterSentenceIndex: diff.afterIndex,
          beforeText: null,
          afterText: diff.afterText,
          similarity: diff.similarity,
          ...cls,
        });
      }
      continue;
    }

    const beforeP = entry.oldIndex === null ? '' : beforeParagraphs[entry.oldIndex];
    const afterP = entry.newIndex === null ? '' : afterParagraphs[entry.newIndex];
    const beforeSentences = entry.oldIndex === null ? [] : beforeSentenceCounts[entry.oldIndex];
    const afterSentences = entry.newIndex === null ? [] : afterSentenceCounts[entry.newIndex];
    const sentenceAlignment = alignSequences(beforeSentences, afterSentences, { threshold: 0.35 });
    const { paragraph, rawChanges } = buildParagraphBlock(
      'modified',
      entry.oldIndex,
      entry.newIndex,
      beforeP,
      afterP,
      beforeSentences,
      afterSentences,
      sentenceAlignment,
    );
    if (rawChanges.length === 0) {
      // 仅排版/标点差异，按未变化段落处理。
      unchangedChars += afterP.length;
      paragraphs.push({
        ...paragraph,
        kind: 'unchanged',
        beforeText: null,
        afterText: null,
        sentences: [],
      });
      continue;
    }
    paragraphs.push(paragraph);
    for (const { diff } of rawChanges) {
      if (diff.kind === 'unchanged') continue;
      const cls = classifyClause(diff.kind, diff.beforeText, diff.afterText);
      const id = `chg_${sha256(
        JSON.stringify([paragraph.id, diff.kind, diff.beforeIndex, diff.afterIndex, diff.beforeText, diff.afterText]),
      ).slice(0, 16)}`;
      changes.push({
        id,
        kind: diff.kind,
        paragraphId: paragraph.id,
        beforeParagraphIndex: paragraph.beforeIndex,
        afterParagraphIndex: paragraph.afterIndex,
        beforeSentenceIndex: diff.beforeIndex,
        afterSentenceIndex: diff.afterIndex,
        beforeText: diff.beforeText,
        afterText: diff.afterText,
        similarity: diff.similarity,
        ...cls,
      });
    }
  }

  const totals = {
    paragraphsBefore: beforeParagraphs.length,
    paragraphsAfter: afterParagraphs.length,
    paragraphsAdded: paragraphs.filter((p) => p.kind === 'added').length,
    paragraphsRemoved: paragraphs.filter((p) => p.kind === 'removed').length,
    paragraphsModified: paragraphs.filter((p) => p.kind === 'modified').length,
    paragraphsUnchanged: paragraphs.filter((p) => p.kind === 'unchanged').length,
    sentencesBefore: totalBeforeSentences,
    sentencesAfter: totalAfterSentences,
    sentencesAdded: changes.filter((c) => c.kind === 'added').length,
    sentencesRemoved: changes.filter((c) => c.kind === 'removed').length,
    sentencesModified: changes.filter((c) => c.kind === 'modified').length,
    sentencesUnchanged: Math.max(
      0,
      totalAfterSentences -
        changes.filter((c) => c.kind === 'added' || c.kind === 'modified').length,
    ),
    changedClauses: changes.length,
  };

  // 整体许可证被替换时只报告 license_replaced，避免两个不同许可证的句子级分类互相矛盾。
  const changeTypes = sortChangeTypes(
    licenseReplaced
      ? (['license_replaced'] as ChangeType[])
      : changes.flatMap((change) => change.changeTypes),
  );
  const affectedDimensions = sortDimensions([
    ...(licenseReplaced ? ALL_DIMENSIONS : []),
    ...changes.flatMap((change) => change.affectedDimensions),
  ]);

  const beforeChars = beforeParagraphs.reduce((sum, paragraph) => sum + paragraph.length, 0);
  const afterChars = afterParagraphs.reduce((sum, paragraph) => sum + paragraph.length, 0);
  const maxChars = Math.max(beforeChars, afterChars, 1);

  return {
    identical,
    formattingOnly,
    changeTypes,
    affectedDimensions,
    summary: {
      ...totals,
      textSimilarity: overallSimilarity,
      unchangedRatio: round4(unchangedChars / maxChars),
      substantiveChanges: changes.length > 0 || changeTypes.length > 0,
    },
    paragraphs,
    changes,
  };
}

// ---------- report assembly / rendering ----------

export interface ReportSourceMeta {
  id: string;
  name: string;
  familyId: string | null;
  familyName: string | null;
  versionId: string | null;
}

export interface ConflictRef {
  sourceId: string;
  versionId: string;
  familyId: string;
  familyName: string;
  type: LicenseDiffReport['conflictRefs'][number]['type'];
  note: string;
}

export interface BuildReportInput {
  before: LicenseDiffReport['before'];
  after: LicenseDiffReport['after'];
  beforeText: string;
  afterText: string;
  source?: ReportSourceMeta | null;
  conflictRefs?: ConflictRef[];
}

export function buildLicenseDiffReport(input: BuildReportInput): LicenseDiffReport {
  const core = diffLicenseTexts(input.beforeText, input.afterText);
  const sourceId = input.source?.id ?? null;
  const id = `diff_${sha256(
    JSON.stringify([input.before.contentHash, input.after.contentHash, sourceId]),
  ).slice(0, 16)}`;
  const queueItemId = `ldq_${sha256(JSON.stringify([id])).slice(0, 16)}`;
  const reviewRequired = core.summary.substantiveChanges;
  const reasons: string[] = [];
  if (reviewRequired) {
    reasons.push('substantive_text_change');
    if (core.changeTypes.includes('license_replaced')) reasons.push('license_replaced');
    if (core.affectedDimensions.length === 0) reasons.push('no_dimension_mapping');
    if ((input.conflictRefs ?? []).length > 0) reasons.push('matches_conflict_record');
  }
  return {
    schemaVersion: '1.0',
    tool: 'fontledger-license-diff',
    id,
    source: input.source ?? null,
    before: input.before,
    after: input.after,
    identical: core.identical,
    formattingOnly: core.formattingOnly,
    changeTypes: core.changeTypes,
    affectedDimensions: core.affectedDimensions,
    summary: core.summary,
    paragraphs: core.paragraphs,
    changes: core.changes,
    conflictRefs: input.conflictRefs ?? [],
    review: {
      required: reviewRequired,
      reasons,
      queueItemId,
    },
    display: {
      mode: 'text_change_and_dimensions_only',
      clauseCount: core.changes.length,
      changeTypes: core.changeTypes,
      affectedDimensions: core.affectedDimensions,
      clauses: core.changes.map((change) => ({
        id: change.id,
        kind: change.kind,
        changeTypes: change.changeTypes,
        affectedDimensions: change.affectedDimensions,
        beforeText: change.beforeText,
        afterText: change.afterText,
      })),
    },
    wordingGate: {
      status: 'pending_legal_review',
      externalExplanatoryCopy: null,
      mode: 'text_change_and_dimensions_only',
    },
  };
}

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function renderLicenseDiffRss(
  report: LicenseDiffReport,
  options: { feedUrl?: string; publishedAt?: string | null } = {},
): string {
  const publishedAt = options.publishedAt ?? report.after.retrievedAt ?? report.before.retrievedAt ?? null;
  const feedUrl = options.feedUrl ?? 'https://github.com/yyxiong/fontledger';
  const titleBase = report.source?.familyName ?? report.source?.name ?? report.after.label;
  const title = `License text change: ${titleBase} (${report.summary.changedClauses} clause${report.summary.changedClauses === 1 ? '' : 's'})`;
  const descriptionLines = [
    `Change types: ${report.changeTypes.join(', ') || 'none'}.`,
    `Affected dimensions: ${report.affectedDimensions.join(', ') || 'none'}.`,
    `Before SHA256: ${report.before.contentHash}.`,
    `After SHA256: ${report.after.contentHash}.`,
  ];
  const clauseLines = report.display.clauses.flatMap((clause, index) => {
    const lines = [
      `#${index + 1} ${clause.kind} [${clause.changeTypes.join(', ')}] dimensions=[${clause.affectedDimensions.join(', ')}]`,
    ];
    if (clause.beforeText) lines.push(`before: ${clause.beforeText}`);
    if (clause.afterText) lines.push(`after: ${clause.afterText}`);
    return lines;
  });
  const description = [...descriptionLines, ...clauseLines].join('\n');
  const itemLink = report.before.url ?? report.after.url ?? feedUrl;
  const pubDate =
    publishedAt && !Number.isNaN(Date.parse(publishedAt))
      ? `<pubDate>${new Date(publishedAt).toUTCString()}</pubDate>`
      : null;
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0">',
    '  <channel>',
    '    <title>FontLedger License Text Changes</title>',
    `    <link>${xmlEscape(feedUrl)}</link>`,
    '    <description>Factual license text differences and affected usage dimensions. No legal conclusion.</description>',
    '    <language>en</language>',
    '    <item>',
    `      <title>${xmlEscape(title)}</title>`,
    `      <link>${xmlEscape(itemLink)}</link>`,
    `      <guid isPermaLink="false">${xmlEscape(report.id)}</guid>`,
    ...(pubDate ? [`      ${pubDate}`] : []),
    `      <category>${xmlEscape(report.changeTypes.join(','))}</category>`,
    `      <category>${xmlEscape(report.affectedDimensions.join(','))}</category>`,
    `      <description>${xmlEscape(description)}</description>`,
    '    </item>',
    '  </channel>',
    '</rss>',
  ];
  return `${lines.join('\n')}\n`;
}
