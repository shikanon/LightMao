import { bm25Term } from './bm25.ts';
import type { MemoryConditions } from './memory-conditions.ts';
import type { MemoryMeaning } from './memory-intent.ts';

export type ProjectMemorySearchNote = {
  id: string;
  path: string;
  title: string;
  category: string;
  body: string;
  tags: string[];
  links: string[];
  updatedAt: string;
};

export const PROJECT_MEMORY_RECALL_LIMIT = 8;
// The host supplies these signals after applying its existing visibility and
// evidence checks. Markdown must never be able to declare itself verified.
type SearchSignals = MemoryConditions &
  Partial<Pick<MemoryMeaning, 'memoryKind' | 'use'>> & {
    verified?: boolean;
    codePaths?: string[];
  };
type SearchContext<T> = (note: T) => SearchSignals;

const normalize = (text: string) =>
  text
    .normalize('NFKC')
    .toLowerCase()
    .trim()
    .replaceAll('\\', '/')
    .replace(/(^|[\s"'(])\.\//gu, '$1');
const wordSegmenter = new Intl.Segmenter('zh', { granularity: 'word' });
const stopWords = new Set([
  '帮我',
  '看看',
  '一下',
  '我们',
  '怎么',
  '为何',
  '为什么',
  '请问',
  'the',
  'for',
  'how',
  'why',
  'to',
  'a',
]);
const genericTerms = new Set(['问题', '错误', '异常', '排查', '报错', 'error', 'issue', 'debug']);

function wholeTermIndex(text: string, term: string): number {
  if (!/^[a-z0-9_./:-]+$/u.test(term) && !term.includes('/')) return text.indexOf(term);
  let index = text.indexOf(term);
  while (index >= 0) {
    const before = text[index - 1] ?? '';
    const end = index + term.length;
    const after = text[end] ?? '';
    const continues =
      /[a-z0-9_/-]/u.test(after) || (/[.:]/u.test(after) && /[a-z0-9_]/u.test(text[end + 1] ?? ''));
    if (!/[a-z0-9_./-]/u.test(before) && !continues) return index;
    index = text.indexOf(term, index + term.length);
  }
  return -1;
}
const containsWholeTerm = (text: string, term: string) => wholeTermIndex(text, term) >= 0;

// Keep structured terms whole. A query for "4.2" must never turn into a
// search for "4" or "2", or match "4.20".
function* tokens(text: string) {
  for (const [token] of text.matchAll(/[a-z0-9_]+(?:[./:-][a-z0-9_]+)*|[^\x00-\x7F]+/gu)) {
    if (/^[a-z0-9_]/u.test(token)) yield token;
    else {
      // ICU may split technical Chinese compounds (e.g. 首帧缓存) entirely
      // into single characters. Preserve adjacent pairs within those runs.
      let previous = '';
      for (const word of wordSegmenter.segment(token)) {
        if (word.isWordLike && /^\p{Script=Han}$/u.test(word.segment)) {
          if (previous) yield previous + word.segment;
          previous = word.segment;
        } else {
          previous = '';
          if (word.isWordLike && word.segment.length > 1) yield word.segment;
        }
      }
    }
  }
}

function queryTerms(query: string) {
  const raw = query.normalize('NFKC').slice(0, 2000);
  const phrase = normalize(raw).replace(/\s+/gu, ' ');
  const identifiers = new Set<string>();
  const natural = new Set<string>();
  for (const [code] of raw.matchAll(/(?<![a-zA-Z0-9_])E[A-Z]{3,}(?![a-zA-Z0-9_])/gu))
    if (!genericTerms.has(normalize(code))) identifiers.add(normalize(code));
  // Include rooted paths and paths containing non-ASCII components.
  // Keep Chinese prose adjacent to ASCII paths out of the path itself.
  const separated = phrase
    .replace(/(\p{Script=Han})(?=[a-z0-9_])/gu, '$1 ')
    .replace(/([a-z0-9_])(?=\p{Script=Han})/gu, '$1 ');
  const rest = separated.replace(/(?:[a-z]:)?\/?(?:[\p{L}0-9_.-]+\/)+[\p{L}0-9_.-]+/gu, (path) => {
    identifiers.add(path.replace(/\.$/u, ''));
    return ' ';
  });
  for (const term of tokens(rest)) {
    if (/[_.:/-]|[a-z]\d{2,}|\d{3,}/u.test(term)) identifiers.add(term);
    else if (!stopWords.has(term) && !identifiers.has(term)) natural.add(term);
  }
  const exact = [...identifiers].slice(0, 64);
  const words = [...natural].slice(0, 64 - exact.length);
  return { phrase, exact, words };
}

function recentFirst(a: ProjectMemorySearchNote, b: ProjectMemorySearchNote) {
  return (
    b.updatedAt.localeCompare(a.updatedAt) ||
    a.path.localeCompare(b.path) ||
    a.id.localeCompare(b.id)
  );
}

function rankWeight(info: SearchSignals, phrase: string, ageDays: number) {
  const reliability =
    info.use === 'resolve' || info.use === 'shadowed'
      ? 0.5
      : info.use === 'verify' || info.incompleteConditions
        ? 0.7
        : info.memoryKind === 'intent' || info.memoryKind === 'fact'
          ? 1.15
          : 1;
  const validation = info.verified === false ? 0.8 : info.verified && reliability >= 1 ? 1.15 : 1;
  const matches = (scope?: string) => !!scope && containsWholeTerm(phrase, normalize(scope));
  const scope = matches(info.withdrawWhen) ? 0.25 : matches(info.appliesWhen) ? 1.25 : 1;
  // Bounded recency relative to this snapshot keeps pagination deterministic.
  const freshness = 1 + 0.08 / (1 + ageDays / 90);
  return reliability * validation * scope * freshness;
}

function scoreNotes<T extends ProjectMemorySearchNote>(
  notes: T[],
  query: string,
  downranked?: ReadonlySet<string>,
  context?: SearchContext<T>,
) {
  const { phrase, exact, words } = queryTerms(query);
  if (!phrase) return [...notes].sort(recentFirst).map((note) => ({ note, hits: 0, score: 0 }));
  const wanted = new Set(words);
  const df = new Map<string, number>();
  let newest = 0,
    totalLength = 0;
  const rows = notes.map((note) => {
    const info = context?.(note) ?? {};
    const title = normalize(note.title);
    const aliases = [note.category, ...note.tags].map(normalize);
    const fields: [string, number][] = [
      [title, 3],
      [aliases.join(' '), 2],
      [normalize([note.path, ...note.links, ...(info.codePaths ?? [])].join(' ')), 1],
      [normalize(note.body), 1],
    ];
    const tf = new Map<string, number>();
    let length = 0;
    if (wanted.size)
      for (const [text, weight] of fields) {
        for (const word of tokens(text)) {
          length += weight;
          if (wanted.has(word)) tf.set(word, (tf.get(word) ?? 0) + weight);
        }
      }
    for (const term of tf.keys()) df.set(term, (df.get(term) ?? 0) + 1);
    totalLength += length;
    const date = Date.parse(note.updatedAt) || 0;
    newest = Math.max(date, newest);
    const contains = (term: string) => fields.some(([text]) => containsWholeTerm(text, term));
    const hits = exact.filter(contains).length;
    const titleHit = title.length >= 2 && containsWholeTerm(phrase, title);
    const aliasHit = aliases.some((a) => a.length >= 2 && containsWholeTerm(phrase, a));
    const literal = containsWholeTerm(title, phrase) ? 2 : contains(phrase) ? 1 : 0;
    return { note, info, tf, length, date, hits, titleHit, aliasHit, literal };
  });
  const average = totalLength / rows.length || 1;
  return rows
    .map(({ note, info, tf, length, date, hits, titleHit, aliasHit, literal }) => {
      let relevance = hits + literal + Number(titleHit) + Number(aliasHit) * 0.5;
      const specific = [...tf.keys()].some((word) => !genericTerms.has(word));
      if (specific || relevance)
        for (const [word, freq] of tf) {
          relevance +=
            bm25Term(freq, df.get(word)!, rows.length, length, average) *
            (genericTerms.has(word) ? 0.12 : 1);
        }
      const weight = rankWeight(info, phrase, (newest - date) / 86400000);
      const score = relevance * weight * (downranked?.has(note.id) ? 0.2 : 1);
      return { note, hits, score };
    })
    .sort((a, b) => b.hits - a.hits || b.score - a.score || recentFirst(a.note, b.note));
}

export function rankProjectMemory<T extends ProjectMemorySearchNote>(
  notes: T[],
  query: string,
  downranked?: ReadonlySet<string>,
  context?: SearchContext<T>,
): T[] {
  if (!query.trim())
    return [...notes].sort(
      (a, b) =>
        Number(!!downranked?.has(a.id)) - Number(!!downranked?.has(b.id)) || recentFirst(a, b),
    );
  return scoreNotes(notes, query, downranked, context)
    .filter((row) => row.score > 0)
    .map((row) => row.note);
}

/** Diversify within each relevance band; an unrelated category never displaces a stronger match. */
export function projectMemoryStartup<T extends ProjectMemorySearchNote>(
  notes: T[],
  intent: string,
  downranked?: ReadonlySet<string>,
  context?: SearchContext<T>,
) {
  const matches = new Set<string>();
  const bands = new Map<string, T[]>();
  for (const { note, hits, score } of scoreNotes(notes, intent, downranked, context)) {
    const key = hits + ':' + score;
    if (score > 0) matches.add(note.id);
    const band = bands.get(key) ?? [];
    band.push(note);
    bands.set(key, band);
  }
  const result: T[] = [];
  const seen = new Set<string>();
  for (const band of bands.values()) {
    const rest: T[] = [];
    for (const note of band) {
      if (seen.has(note.category)) rest.push(note);
      else {
        result.push(note);
        seen.add(note.category);
      }
    }
    result.push(...rest);
  }
  return { ordered: result, matches };
}

export function projectMemoryStartupOrder<T extends ProjectMemorySearchNote>(
  notes: T[],
  intent: string,
): T[] {
  return projectMemoryStartup(notes, intent).ordered;
}

/** Return an original-text window near the most specific literal hit. */
export function memoryMatchWindow(body: string, query: string, limit: number) {
  const { phrase, exact, words } = queryTerms(query);
  const terms = [...exact, ...words.sort((a, b) => b.length - a.length)];
  if (!terms.length && phrase) terms.push(phrase);
  const lower = body.toLowerCase().replaceAll('\\', '/');
  const hits = terms.map((term) => wholeTermIndex(lower, term)).filter((index) => index >= 0);
  const start = Math.max(0, (hits[0] ?? 0) - Math.floor(limit / 3));
  const from = start && /[\uDC00-\uDFFF]/u.test(body[start]) ? start - 1 : start;
  let end = Math.min(body.length, from + limit);
  if (end < body.length && /[\uD800-\uDBFF]/u.test(body[end - 1])) end--;
  return {
    text: body.slice(from, end),
    partial: from > 0 || end < body.length,
    ...(terms.length && hits.length < terms.length ? { partialMatch: true } : {}),
  };
}

// Compare only the model-written scenario with the current query, using
// the same local tokenizer as project memory. A shared generic word alone
// is not enough to change the order of otherwise relevant candidates.
export function matchesMemoryScenario(scenario: string, query: string) {
  const { phrase, exact, words } = queryTerms(scenario);
  const normalized = normalize(query);
  if (!phrase || !normalized) return false;
  if (containsWholeTerm(normalized, phrase)) return true;
  if (exact.some(t => !containsWholeTerm(normalized, t)) ||
      words.some(t => /[a-z]/u.test(t) && !containsWholeTerm(normalized, t))) return false;
  const terms = [...exact, ...words.filter(w => !genericTerms.has(w))];
  const hits = terms.filter(t => containsWholeTerm(normalized, t)).length;
  return hits >= 2 && hits * 2 >= terms.length;
}
