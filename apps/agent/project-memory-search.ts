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

function containsWholeTerm(text: string, term: string): boolean {
  if (!/^[a-z0-9_./:-]+$/u.test(term)) return text.includes(term);
  let index = text.indexOf(term);
  while (index >= 0) {
    const before = text[index - 1] ?? '';
    const after = text[index + term.length] ?? '';
    if (!/[a-z0-9_./:-]/u.test(before) && !/[a-z0-9_./:-]/u.test(after)) return true;
    index = text.indexOf(term, index + term.length);
  }
  return false;
}

function noteFields(note: ProjectMemorySearchNote) {
  return {
    title: normalize(note.title),
    keywords: [note.category, ...note.tags].map(normalize),
    links: normalize([note.path, ...note.links].join(' ')),
    body: normalize(note.body),
  };
}

function termScore(fields: ReturnType<typeof noteFields>, term: string): number {
  if (fields.title === term) return 30;
  if (fields.keywords.includes(term)) return 24;
  if (containsWholeTerm(fields.title, term)) return 16;
  if (fields.title.includes(term)) return 10;
  if (fields.keywords.some((keyword) => keyword.includes(term))) return 9;
  if (containsWholeTerm(fields.body, term)) return 5;
  if (containsWholeTerm(fields.links, term)) return 4;
  if (fields.body.includes(term) || fields.links.includes(term)) return 2;
  return 0;
}

function recentFirst(a: ProjectMemorySearchNote, b: ProjectMemorySearchNote) {
  return b.updatedAt.localeCompare(a.updatedAt) || a.path.localeCompare(b.path);
}

export function rankProjectMemory<T extends ProjectMemorySearchNote>(
  notes: T[],
  query: string,
): T[] {
  const phrase = normalize(query).replace(/\s+/gu, ' ');
  if (!phrase) return [...notes].sort(recentFirst);
  const terms = [...new Set(phrase.split(' '))];
  return notes
    .flatMap((note) => {
      const fields = noteFields(note);
      const scores = terms.map((term) => termScore(fields, term));
      if (scores.includes(0)) return [];
      const exact = fields.title === phrase ? 60 : 0;
      return [{ note, score: exact + scores.reduce((total, score) => total + score, 0) }];
    })
    .sort((a, b) => b.score - a.score || recentFirst(a.note, b.note))
    .map(({ note }) => note);
}

/** Use metadata in the current request and diversify the bounded startup directory. */
export function projectMemoryStartupOrder<T extends ProjectMemorySearchNote>(
  notes: T[],
  intent: string,
): T[] {
  const request = normalize(intent).slice(0, 2000);
  // Keep dotted versions and identifiers intact alongside segmented Chinese words.
  const terms = new Set((request.match(/[a-z0-9_][a-z0-9_.:-]+/gu) ?? []).slice(0, 40));
  for (const word of wordSegmenter.segment(request)) {
    if (terms.size >= 60) break;
    if (word.isWordLike && /\p{Script=Han}/u.test(word.segment) && word.segment.length >= 2)
      terms.add(word.segment);
  }
  const ranked = notes
    .map((note) => {
      const names = [note.title, ...note.tags].map(normalize);
      const exact = names.some(
        (name) =>
          name.length >= 2 &&
          (containsWholeTerm(request, name) ||
            [...name.matchAll(/\p{Script=Han}{2,}/gu)].some(([phrase]) =>
              request.includes(phrase),
            )),
      );
      const matchingTerms = [...terms].filter((term) =>
        names.some((name) => containsWholeTerm(name, term)),
      );
      return { note, score: (exact ? 12 : 0) + Math.min(4, matchingTerms.length) };
    })
    .sort((a, b) => b.score - a.score || recentFirst(a.note, b.note));
  const firstByCategory = new Set<string>();
  const prioritised: T[] = [];
  const remaining: T[] = [];
  for (const { note } of ranked) {
    if (firstByCategory.has(note.category)) remaining.push(note);
    else {
      firstByCategory.add(note.category);
      prioritised.push(note);
    }
  }
  return [...prioritised, ...remaining];
}
