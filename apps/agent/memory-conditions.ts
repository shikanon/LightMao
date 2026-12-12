// Exact clauses stay attached to their own source. They can narrow a claim,
// never authenticate an author, confer permissions, or promote a hypothesis.
export type MemoryConditions = {
  appliesWhen?: string;
  withdrawWhen?: string;
  incompleteConditions?: true;
};

type RecordWithSource = {
  body: string;
  source?: { quote?: string };
  extraFrontmatter?: Record<string, unknown>;
};

export function memoryConditions(note: RecordWithSource): MemoryConditions {
  const result: MemoryConditions = {};
  const add = (field: 'appliesWhen' | 'withdrawWhen', value: unknown) => {
    if (value == null) return;
    if (typeof value !== 'string' || !value.trim() || /[\r\n\p{Cc}]/u.test(value)) {
      result.incompleteConditions = true;
      return;
    }
    const line = value.trim();
    if (result[field] === line) return;
    if (line.length > 160 || result[field]) {
      result.incompleteConditions = true;
      return;
    }
    result[field] = line;
  };
  const fm = note.extraFrontmatter;
  add('appliesWhen', fm?.appliesWhen);
  add('appliesWhen', fm?.scope);
  add('withdrawWhen', fm?.withdrawWhen);
  for (const text of [note.body, note.source?.quote]) {
    if (!text) continue;
    for (const [, name, line] of text.matchAll(
      /^[ \t]*(适用范围|适用条件|失效条件|撤回条件|appliesWhen|withdrawWhen)[ \t]*[:：]([^\r\n]*)/gimu,
    )) {
      add(/^(?:适用|applies)/iu.test(name) ? 'appliesWhen' : 'withdrawWhen', line);
    }
  }
  // Never expose only one side of a conflicting or overlong condition.
  return result.incompleteConditions ? { incompleteConditions: true } : result;
}
