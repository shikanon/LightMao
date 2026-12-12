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
const normalize = (text: string) => text.normalize('NFKC').toLowerCase().trim();
const wordSegmenter = new Intl.Segmenter('zh', { granularity: 'word' });

function wholeTermIndex(text: string, term: string): number {
  if (!/^[a-z0-9_./:-]+$/u.test(term)) return text.indexOf(term);
  let index = text.indexOf(term);
  while (index >= 0) {
    const before = text[index - 1] ?? '';
    const after = text[index + term.length] ?? '';
    if (!/[a-z0-9_./:-]/u.test(before) && !/[a-z0-9_./:-]/u.test(after)) return index;
    index = text.indexOf(term, index + term.length);
  }
  return -1;
}

const containsWholeTerm = (text: string, term: string) => wholeTermIndex(text, term) >= 0;
const isIdentifier = (term: string) => /(?:[a-z_]+[0-9]{2,}|[a-z0-9_]+[./:][a-z0-9_]+)/u.test(term);

function noteFields(note: ProjectMemorySearchNote) {
  return {
    title: normalize(note.title),
    keywords: [note.category, ...note.tags].map(normalize),
    links: normalize([note.path, ...note.links].join(' ')),
    body: normalize(note.body),
  };
}

const stopWords = new Set(['帮我', '看看', '一下', '我们', '怎么', '为何', '为什么', '请问', 'the', 'for', 'how', 'why', 'to', 'a']);
const genericTerms = new Set(['问题', '错误', '异常', '排查', '报错', 'error', 'issue', 'debug']);

function queryTerms(phrase: string): string[] {
  // Keep identifiers, dotted versions and paths intact. The full phrase is also
  // scored so a single-character search and a literal title remain useful.
  const terms = new Set(phrase.match(/[a-z0-9_]+(?:[./:-][a-z0-9_]+)*/gu) ?? []);
  for (const part of phrase.split(' ')) {
    if (/^\p{Script=Han}{1,12}$/u.test(part)) terms.add(part);
  }
  for (const word of wordSegmenter.segment(phrase)) {
    if (word.isWordLike && word.segment.length > 1 && /\p{Script=Han}/u.test(word.segment)) {
      terms.add(word.segment);
    }
  }
  if (!terms.size && phrase) terms.add(phrase);
  return [...terms].filter(term => !stopWords.has(term))
    .sort((a, b) => Number(isIdentifier(b)) - Number(isIdentifier(a))).slice(0, 64);
}

function termScore(fields: ReturnType<typeof noteFields>, term: string): number {
  if (fields.title === term) return 30;
  if (fields.keywords.includes(term)) return 24;
  if (containsWholeTerm(fields.title, term)) return 16;
  if (fields.keywords.some(keyword => containsWholeTerm(keyword, term))) return 9;
  if (containsWholeTerm(fields.body, term)) return 5;
  if (containsWholeTerm(fields.links, term)) return 3;
  return 0;
}

function recentFirst(a: ProjectMemorySearchNote, b: ProjectMemorySearchNote) {
  return b.updatedAt.localeCompare(a.updatedAt) || a.path.localeCompare(b.path);
}

function scoreNotes<T extends ProjectMemorySearchNote>(notes: T[], query: string, downranked?: ReadonlySet<string>) {
  const phrase = normalize(query).replace(/\s+/gu, ' ').slice(0, 2000);
  const terms = queryTerms(phrase);
  const rows = notes.map(note => {
    const fields = noteFields(note);
    const titleHit = fields.title.length >= 2 && containsWholeTerm(phrase, fields.title);
    const aliasHit = fields.keywords.some(word => word.length > 1 && containsWholeTerm(phrase, word));
    const phraseScore = phrase ? termScore(fields, phrase) : 0;
    return { note, phraseScore, titleHit, aliasHit, scores: terms.map(term => termScore(fields, term)) };
  });
  // Rare terms disambiguate symptoms shared by many unrelated notes.
  const weights = terms.map((term, index) => {
    const count = rows.reduce((n, row) => n + Number(row.scores[index] > 0), 0);
    return (1 + Math.log((rows.length + 1) / (count + 1))) * (genericTerms.has(term) ? 0.12 : 1);
  });
  return rows.map(({ note, phraseScore, titleHit, aliasHit, scores }) => {
    const matched = scores.filter(value => value > 0).length;
    const specific = terms.some((term, i) => scores[i] && !genericTerms.has(term));
    // An exact requested version/path/error is stronger than a title sharing generic words.
    const identifier = terms.some((term, i) => scores[i] && isIdentifier(term));
    const score = phrase && (specific || phraseScore || titleHit || aliasHit) ?
      (identifier ? 160 : 0) + phraseScore * 2 + (titleHit ? 24 : 0) + (aliasHit ? 8 : 0) +
      scores.reduce((sum, value, i) => sum + value * weights[i], 0) + matched : 0;
    return { note, score: downranked?.has(note.id) ? score * 0.2 : score };
  }).sort((a, b) => b.score - a.score || recentFirst(a.note, b.note));
}

export function rankProjectMemory<T extends ProjectMemorySearchNote>(notes: T[], query: string, downranked?: ReadonlySet<string>): T[] {
  if (!query.trim()) return [...notes].sort((a,b) =>
    Number(!!downranked?.has(a.id)) - Number(!!downranked?.has(b.id)) || recentFirst(a,b));
  return scoreNotes(notes, query, downranked).filter(row => row.score > 0).map(row => row.note);
}

/** Diversify within each relevance band; an unrelated category never displaces a stronger match. */
export function projectMemoryStartup<T extends ProjectMemorySearchNote>(notes: T[], intent: string, downranked?: ReadonlySet<string>) {
  const matches = new Set<string>();
  const bands = new Map<number, T[]>();
  for (const { note, score } of scoreNotes(notes, intent, downranked)) {
    if (score > 0) matches.add(note.id);
    const band = bands.get(score) ?? [];
    band.push(note);
    bands.set(score, band);
  }
  const result: T[] = [];
  const seen = new Set<string>();
  for (const band of bands.values()) {
    const rest: T[] = [];
    for (const note of band) {
      if (seen.has(note.category)) rest.push(note);
      else { result.push(note); seen.add(note.category); }
    }
    result.push(...rest);
  }
  return { ordered: result, matches };
}

export function projectMemoryStartupOrder<T extends ProjectMemorySearchNote>(notes: T[], intent: string): T[] {
  return projectMemoryStartup(notes, intent).ordered;
}

/** Return an original-text window near the most specific literal hit. */
export function memoryMatchWindow(body: string, query: string, limit: number) {
  const terms = queryTerms(normalize(query)).sort((a, b) =>
    Number(isIdentifier(b)) - Number(isIdentifier(a)) || b.length - a.length);
  const lower = body.toLowerCase();
  const hits = terms.map(term => wholeTermIndex(lower, term)).filter(index => index >= 0);
  const start = Math.max(0, (hits[0] ?? 0) - Math.floor(limit / 3));
  const from = start && /[\uDC00-\uDFFF]/u.test(body[start]) ? start - 1 : start;
  let end = Math.min(body.length, from + limit);
  if (end < body.length && /[\uD800-\uDBFF]/u.test(body[end - 1])) end--;
  return { text: body.slice(from, end), partial: from > 0 || end < body.length,
    ...(terms.length && hits.length < terms.length ? { partialMatch: true } : {}) };
}
