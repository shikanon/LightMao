import { z } from 'zod';

export const exactFileEdits = z.array(z.object({
  oldText: z.string().min(1).max(8000),
  newText: z.string().max(32000),
}).strict()).min(1).max(8).refine(
  (edits) => edits.reduce((sum, edit) => sum + edit.oldText.length, 0) <= 32000 &&
    edits.reduce((sum, edit) => sum + edit.newText.length, 0) <= 32000,
  '整批原文与新文各不能超过32000字符',
);

export const exactFileEditBatchInput = z.object({
  path: z.string().min(1),
  expectedSha256: z.string().regex(/^[a-f0-9]{64}$/u),
  edits: exactFileEdits,
}).strict();

/** Resolve all anchors on the original text. A replacement cannot create a
 * later anchor, and rejected batches never produce partially changed text. */
export function replaceExactFileEdits(before: string, raw: unknown) {
  const ranges = exactFileEdits.parse(raw).map(({ oldText, newText }) => {
    const start = before.indexOf(oldText);
    if (start < 0 || before.indexOf(oldText, start + 1) !== -1)
      throw Error('原文片段未找到或不唯一，整批编辑未执行；请提供唯一上下文');
    return { start, end: start + oldText.length, newText };
  }).sort((a, b) => a.start - b.start);
  if (ranges.some((range, i) => i > 0 && range.start < ranges[i - 1].end))
    throw Error('原文片段重叠，整批编辑未执行');
  return ranges.reduceRight((text, range) =>
    text.slice(0, range.start) + range.newText + text.slice(range.end), before);
}
