// Exact clauses stay attached to their own source. They can narrow a claim,
// never authenticate an author, confer permissions, or promote a hypothesis.
export type MemoryConditions = {
  appliesWhen?: string;
  withdrawWhen?: string;
  verifyWith?: string;
  alternative?: string;
  incompleteConditions?: true;
};

type RecordWithSource = {
  body: string;
  source?: { quote?: string };
  extraFrontmatter?: Record<string, unknown>;
};

export function memoryConditions(note: RecordWithSource): MemoryConditions {
  const result: MemoryConditions = {};
  const add = (field: Exclude<keyof MemoryConditions, 'incompleteConditions'>, value: unknown) => {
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
  add('verifyWith', fm?.verifyWith);
  add('alternative', fm?.alternative);
  for (const text of [note.body, note.source?.quote]) {
    if (!text) continue;
    for (const [, name, line] of text.matchAll(
      /^[ \t]*(适用范围|适用条件|失效条件|撤回条件|验证方法|核验方法|替代路径|appliesWhen|withdrawWhen|verifyWith|alternative)[ \t]*[:：]([^\r\n]*)/gimu,
    )) {
      // Only the reviewed note can propose actions. A quoted user/tool
      // excerpt can still narrow its applicability.
      if (text !== note.body && /^(?:验证|核验|verifyWith|替代|alternative)/iu.test(name)) continue;
      add(
        /^(?:适用|applies)/iu.test(name)
          ? 'appliesWhen'
          : /^(?:验证|核验|verifyWith)/iu.test(name)
            ? 'verifyWith'
            : /^(?:替代|alternative)/iu.test(name)
              ? 'alternative'
              : 'withdrawWhen',
        line,
      );
    }
  }
  // Never expose only one side of a conflicting or overlong condition.
  return result.incompleteConditions ? { incompleteConditions: true } : result;
}
