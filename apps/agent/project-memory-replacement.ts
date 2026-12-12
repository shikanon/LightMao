import { memoryConditions } from './memory-conditions.ts';

/** Exact, scoped rule identities can be replaced automatically. Similarity only
 * nominates candidates for a human decision; retrieval aliases are not authority. */
export function memoryRuleKey(label: string): string {
  const title = label.normalize('NFKC').toLowerCase().trim().replace(/\s+/gu, ' ');
  if (/^(?:构建|打包|构建命令|构建脚本|打包命令|打包脚本|build command)$/u.test(title))
    return 'project:build-command';
  return title;
}

/** A rule with one literal value can be replaced without discarding prose,
 * exceptions, or a module-specific scope recorded in its frontmatter. */
export function singleMemoryRuleValue(note: { title: string; body: string; counterTo?: string; source?: { quote?: string }; extraFrontmatter?: Record<string, unknown> }) {
  if (note.counterTo || Object.keys(memoryConditions(note)).length || Object.keys(note.extraFrontmatter ?? {}).some(key => /scope|applicability|condition|except|when|适用|范围/iu.test(key))) return;
  const lines = note.body.trim().split(/\r?\n/u).map(line => line.trim()).filter(Boolean);
  if (lines.length === 2 && lines[0] === '# ' + note.title) lines.shift();
  if (lines.length !== 1) return;
  const pair = lines[0].match(/^(.{1,100}?)\s*[:：=]\s*(\S.*?)$/u) ??
    lines[0].match(/^(.{1,100})\s*为\s*(\S.*?)$/u);
  if (!pair || memoryRuleKey(pair[1]) !== memoryRuleKey(note.title)) return;
  const value = pair[2].trim().replace(/。$/u, '');
  if (!/^(?:[a-z0-9@_./+~:$-]+(?: [a-z0-9@_./+~:$-]+){0,15}|[\p{Script=Han}]{1,16})$/iu.test(value) ||
      /\b(?:if|unless|except|only|but|and|or)\b|如果|仅在|仅限|只在|否则|或|以及|但是|除外/iu.test(value)) return;
  return value;
}

export type ReplacementRef = { id: string; revision: number };
type NamedNote = ReplacementRef & {
  title: string; tags: string[]; category: string; body: string; locked: boolean;
};

const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
function titleTerms(title: string) {
  return new Set(Array.from(segmenter.segment(title.toLowerCase()))
    .filter(part => part.isWordLike && part.segment.length >= 2).map(part => part.segment));
}

/** A generic symptom or a shared category alone does not select an old rule. */
export function suggestedMemoryReplacements<T extends NamedNote>(
  note: NamedNote, pool: T[], proposedId?: string,
): T[] {
  const key = memoryRuleKey(note.title);
  if (!key) return [];
  const a = titleTerms(note.title);
  return pool.filter(other => {
    if (other.id === note.id) return false;
    if (other.id === proposedId || memoryRuleKey(other.title) === key) return true;
    if (other.tags.some(tag => memoryRuleKey(tag) === key)) return true;
    if (note.category !== other.category && note.category !== 'general') return false;
    const b = titleTerms(other.title);
    const matched = [...a].filter(term => b.has(term)).length;
    return matched >= 2 && matched / Math.min(a.size, b.size) >= 0.7;
  }).sort((a, b) => Number(b.id === proposedId) - Number(a.id === proposedId)
    || a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
}
