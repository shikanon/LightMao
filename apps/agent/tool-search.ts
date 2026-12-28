import type { AgentTool } from '@earendil-works/pi-agent-core';
import { bm25Term } from './bm25.ts';

// The query comes from a tool call, never from the user message. Only rank
// the current authorized projection. No corpus or MCP metadata crosses runs.
const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
const normalize = (s: string) => s.normalize('NFKC').toLowerCase().trim();
function terms(value: string) {
  const words: string[] = [];
  for (const part of segmenter.segment(normalize(value.replaceAll('_', ' ')))) {
    if (part.isWordLike) words.push(part.segment);
  }
  return words;
}

/** BM25 on a small, ephemeral catalog. Repeat name and label for field weight.
 * Exact identifiers sort first, even in a large, similarly named MCP family. */
export function searchTools(pool: AgentTool[], groups: Record<string, string[]>, query: string) {
  const q = normalize(query);
  const words = new Set(terms(q));
  const identifiers = new Set(q.match(/[a-z0-9_-]+/gu));
  const df = new Map<string, number>();
  const membership = new Map<string, string[]>();
  for (const [group, names] of Object.entries(groups)) {
    for (const name of names) {
      const list = membership.get(name) ?? [];
      list.push(group);
      membership.set(name, list);
    }
  }
  const docs = pool.map((tool) => {
    const names = membership.get(tool.name) ?? [];
    const label = tool.label || '';
    const heading = tool.name + ' ' + label;
    const tokens = terms(
      heading +
        ' ' +
        heading +
        ' ' +
        names.join(' ') +
        ' ' +
        (tool.description || '').slice(0, 600),
    );
    const tf = new Map<string, number>();
    for (const word of tokens) if (words.has(word)) tf.set(word, (tf.get(word) || 0) + 1);
    for (const word of tf.keys()) df.set(word, (df.get(word) || 0) + 1);
    return { tool, names, tf, length: tokens.length };
  });
  const avg = docs.reduce((sum, doc) => sum + doc.length, 0) / docs.length || 1;
  return docs
    .map(({ tool, names, tf, length }) => {
      const name = normalize(tool.name);
      const exact =
        name === q ? 3 : identifiers.has(name) ? 2 : Number(normalize(tool.label || '') === q);
      let score = 0;
      for (const [word, freq] of tf) {
        score += bm25Term(freq, df.get(word)!, docs.length, length, avg);
      }
      return { tool, names, exact, score };
    })
    .filter((d) => d.exact || d.score > 0)
    .sort(
      (a, b) => b.exact - a.exact || b.score - a.score || a.tool.name.localeCompare(b.tool.name),
    )
    .map(({ tool, names }) => ({
      name: tool.name,
      label: tool.label?.slice(0, 80),
      groups: names,
      description: tool.description?.slice(0, 130),
    }));
}
