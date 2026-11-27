const STOPWORDS = new Set([
  '的', '了', '嗎', '吧', '呢', '啊', '喔', '哦', '是', '在', '有', '和', '與', '及', '或',
  '我', '你', '他', '她', '它', '我們', '你們', '他們', '自己', '大家', '每個', '一個',
  '這', '那', '這個', '那個', '這些', '那些', '這樣', '那樣', '這裡', '那裡',
  '今天', '昨天', '明天', '現在', '真的', '其實', '覺得', '感覺', '可能', '可以',
  '應該', '一定', '還是', '但是', '可是', '所以', '因為', '如果', '然後', '而且',
  '就是', '都是', '也是', '不是', '沒有', '什麼', '怎麼', '為什麼', '多少', '已經',
  '一直', '非常', '比較', '有點', '一點', '不', '很', '也', '都', '就', '才', '又', '還',
  'the', 'and', 'for', 'that', 'this', 'with', 'you', 'your', 'are', 'was', 'were',
  'have', 'has', 'had', 'not', 'but', 'from', 'they', 'their', 'them', 'its', 'our',
  'can', 'could', 'would', 'should', 'will', 'just', 'really', 'about', 'what', 'when',
]);

const SEGMENTER = new Intl.Segmenter('zh-Hant', { granularity: 'word' });

export function normalizeText(value: string): string {
  return value.normalize('NFKC').toLowerCase().replace(/[\u200B-\u200D\uFEFF]/gu, '').replace(/\s+/gu, ' ').trim();
}

function cleanText(text: string): string {
  // Punctuation placeholders prevent making an adjacent phrase across removed content.
  return normalizeText(text)
    .replace(/https?:\/\/\S+|www\.\S+/giu, '。')
    .replace(/<(?:(?:@!?|@&|#)\d+|a?:\w+:\d+)>|@[\p{L}\p{N}_.]+/gu, '。');
}

function isCandidate(term: string): boolean {
  if (STOPWORDS.has(term)) return false;
  const hanCount = (term.match(/\p{Script=Han}/gu) ?? []).length;
  if (hanCount >= 2) return [...term].length <= 16;
  return hanCount === 0 && /[a-z]{3}/u.test(term) && term.length <= 48;
}

/** Cacheable document-local candidate counts; no corpus traversal or document identity required. */
export function keywordFrequencies(text: string): Map<string, number> {
  const cleaned = cleanText(text);
  const counts = new Map<string, number>();
  let previous: { text: string; end: number } | null = null;
  const add = (candidate: string): void => {
    if (isCandidate(candidate)) counts.set(candidate, (counts.get(candidate) ?? 0) + 1);
  };
  for (const segment of SEGMENTER.segment(cleaned)) {
    const term = segment.segment;
    if (!segment.isWordLike || STOPWORDS.has(term) || !/^[\p{Script=Han}\p{Script=Latin}]+$/u.test(term)) {
      if (!/^\s+$/u.test(term)) previous = null;
      continue;
    }
    add(term);
    if (previous && /^\s*$/u.test(cleaned.slice(previous.end, segment.index))) {
      const join = /[a-z]$/u.test(previous.text) && /^[a-z]/u.test(term) ? ' ' : '';
      add(`${previous.text}${join}${term}`);
    }
    previous = { text: term, end: segment.index + term.length };
  }
  return counts;
}

/** Deterministic TF-IDF over active selected-post text, with a mild specificity bonus. */
export function extractKeywords(text: string, corpus: readonly string[] = [], max = 5): string[] {
  if (!Number.isInteger(max) || max < 0) throw new RangeError('Keyword limit must be a non-negative integer');
  const target = keywordFrequencies(text);
  if (!target.size || max === 0) return [];
  const documents = [...corpus];
  if (!documents.some((document) => normalizeText(document) === normalizeText(text))) documents.push(text);
  const documentTerms = documents.map((document) => new Set(keywordFrequencies(document).keys()));
  const documentFrequencies = new Map([...target.keys()].map((keyword) => [keyword,
    documentTerms.reduce((total, terms) => total + Number(terms.has(keyword)), 0)]));
  return scoreKeywordFrequencies(target, documents.length, documentFrequencies, max);
}

/** Score only target candidates against precomputed corpus counts (for the D1 cache path). */
export function scoreKeywordFrequencies(
  target: ReadonlyMap<string, number>,
  documentCount: number,
  documentFrequencies: ReadonlyMap<string, number>,
  max = 5,
): string[] {
  if (!Number.isInteger(max) || max < 0) throw new RangeError('Keyword limit must be a non-negative integer');
  if (!Number.isSafeInteger(documentCount) || documentCount < 0) throw new RangeError('Document count must be non-negative');
  return [...target.entries()]
    .map(([keyword, count]) => {
      const documentFrequency = documentFrequencies.get(keyword) ?? 0;
      const idf = Math.log((documentCount + 1) / (documentFrequency + 1)) + 1;
      const specificity = 1 + Math.min([...keyword].length, 12) / 24;
      return { keyword, score: (1 + Math.log(count)) * idf * specificity };
    })
    .sort((a, b) => b.score - a.score || (a.keyword < b.keyword ? -1 : a.keyword > b.keyword ? 1 : 0))
    .slice(0, Math.min(5, max))
    .map(({ keyword }) => keyword);
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function matchesKeyword(message: string, keyword: string): boolean {
  const normalizedMessage = cleanText(message);
  const normalizedKeyword = normalizeText(keyword);
  if (!normalizedKeyword) return false;
  if (/\p{Script=Han}/u.test(normalizedKeyword)) return normalizedMessage.includes(normalizedKeyword);
  // Latin terms must not match substrings of another Latin word or identifier.
  const escaped = escapeRegex(normalizedKeyword);
  return new RegExp(`(?<![\\p{Script=Latin}\\p{Number}_])${escaped}(?![\\p{Script=Latin}\\p{Number}_])`, 'u').test(normalizedMessage);
}

export interface KeywordCandidate {
  postId: string;
  keywords: readonly string[];
  votes: number;
  selectedAt: number;
}

export interface KeywordMatch {
  postId: string;
  keyword: string;
  matchLength: number;
  votes: number;
  selectedAt: number;
}

/** Cooldowns and selection validity are handled by the caller before ranking. */
export function rankKeywordMatches(message: string, candidates: readonly KeywordCandidate[]): KeywordMatch[] {
  const matches: KeywordMatch[] = [];
  for (const candidate of candidates) {
    const keywords = candidate.keywords.filter((keyword) => matchesKeyword(message, keyword));
    keywords.sort((a, b) => [...normalizeText(b)].length - [...normalizeText(a)].length || (a < b ? -1 : a > b ? 1 : 0));
    const keyword = keywords[0];
    if (keyword) matches.push({
      postId: candidate.postId,
      keyword,
      matchLength: [...normalizeText(keyword)].length,
      votes: candidate.votes,
      selectedAt: candidate.selectedAt,
    });
  }
  return matches.sort((a, b) => b.matchLength - a.matchLength || b.votes - a.votes || b.selectedAt - a.selectedAt || (a.postId < b.postId ? -1 : a.postId > b.postId ? 1 : 0));
}
