import { runInNewContext } from 'node:vm';
import { z } from 'zod';

export const archiveSearchInput = z
  .object({
    ref: z.string().min(1).max(256),
    query: z.string().min(1).max(200),
    isRegex: z.boolean().default(false),
    offset: z.number().int().nonnegative().default(0),
    view: z.enum(['result', 'archive']).default('result'),
  })
  .strict();

// Use unmodified JS string indexes (UTF-16), just like read_tool_result.
// Patterns are passed as data. Bound even a catastrophic regex in the VM.
export function archiveMatches(text: string, query: string, regex: boolean, offset: number) {
  if (offset > text.length) throw Error('offset 超出原文长度');
  const pattern = regex ? query : query.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  try {
    return JSON.parse(
      runInNewContext(
        `(() => {
      const re = new RegExp(pattern, 'gmu');
      re.lastIndex = offset;
      const matches = [];
      let m;
      while ((m = re.exec(text))) {
        if (m.index < offset) { re.lastIndex = offset + 1; continue; }
        if (matches.length === 4) return JSON.stringify({matches, nextOffset:m.index});
        const start = Math.max(0,m.index-32), end = m.index + m[0].length;
        matches.push({offset:m.index,end,snippetOffset:start,snippet:text.slice(start,Math.min(text.length,m.index+80))});
        if (!m[0].length) re.lastIndex += (text.codePointAt(m.index) > 65535 ? 2 : 1);
      }
      return JSON.stringify({matches, nextOffset:null});
    })()`,
        { text, pattern, offset },
        { timeout: 150 },
      ) as string,
    ) as {
      matches: { offset: number; end: number; snippetOffset: number; snippet: string }[];
      nextOffset: number | null;
    };
  } catch {
    throw Error('检索表达式无效或超时。请缩小表达式或用字面查询。');
  }
}
