export type ProjectMemoryCorrection = {
  subject: string;
  previous?: string;
  current: string;
  start: number;
  end: number;
};

/** Only explicit, standalone declarations in a real user's message enter the intake. */
export function parseProjectMemoryCorrection(text: string): ProjectMemoryCorrection | undefined {
  const body = text.trimStart();
  const start = text.length - body.length;
  // A directive later in pasted prose is not a direct user declaration.
  const trimmed = body.split('\n', 1)[0].trimEnd();
  if (trimmed.length < 8 || trimmed.length > 600) return undefined;
  const change = trimmed.match(/^(?:更正|纠正|Correction)\s*[:：]\s*(.+)$/iu)?.[1];
  const remember = trimmed.match(/^(?:请记住|项目记忆|Remember)\s*[:：]\s*(.+)$/iu)?.[1];
  const transition =
    change?.match(/^(.{1,100}?)\s*从\s*(.+?)\s*(?:改为|改成|更正为)\s*(.+)$/u) ??
    change?.match(/^(.{1,100}?)\s+from\s+(.+?)\s+to\s+(.+)$/iu);
  const assignment =
    remember?.match(/^(.{1,100}?)\s*[:：=]\s*(.+)$/u) ??
    change?.match(/^(.{1,100}?)\s*(?:应为|改为|改用|更正为|[:：=])\s*(.+)$/u);
  if (!transition && !assignment) return undefined;
  const subject = (transition?.[1] ?? assignment![1]).trim();
  const previous = transition?.[2].trim();
  const current = (transition?.[3] ?? assignment![2]).trim().replace(/[。；;]$/u, '');
  if (!subject || !current || !/[\p{L}\p{N}]/u.test(subject) || current === previous)
    return undefined;
  return { subject, previous, current, start, end: start + trimmed.length };
}
