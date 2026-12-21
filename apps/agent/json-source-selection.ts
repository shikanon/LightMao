import { createHash } from 'node:crypto';
import { z } from 'zod';

export const jsonSourceLimits = { bytes: 512 * 1024, depth: 64, nodes: 65536,
  pointerChars: 400, pageChars: 4000, outputChars: 4800 } as const;
const request = z.object({
  path: z.string().min(1).max(400).regex(/\.json$/iu),
  jsonPointer: z.string().max(jsonSourceLimits.pointerChars),
  valueOffset: z.number().int().nonnegative().safe().default(0),
  limit: z.number().int().min(1).max(jsonSourceLimits.pageChars).default(2400),
}).strict();
const fail = (message: string, code: string): never => {
  throw Object.assign(new Error(message), { code });
};
type Node = { start: number; end: number; children?: Map<string, Node> };

/** Locate original UTF-16 source spans, never stringify a parsed subtree.
 * Reject ambiguous keys (including escape-equivalent spellings) throughout
 * the document rather than silently selecting JSON.parse's last value. */
export function selectJsonSourceRange(text: string, pointer: string): { start: number; end: number } {
  if (Buffer.byteLength(text) > jsonSourceLimits.bytes)
    fail('JSON原文超过512 KiB读取范围', 'PROJECT_JSON_SOURCE_LIMIT');
  if (typeof pointer !== 'string' || pointer.length > jsonSourceLimits.pointerChars ||
      pointer !== '' && !pointer.startsWith('/') || /~(?:[^01]|$)/u.test(pointer))
    fail('JSON Pointer须为RFC6901字符串，转义使用~0和~1', 'PROJECT_JSON_POINTER_INVALID');
  try { JSON.parse(text); }
  catch { fail('当前文件不是完整有效JSON', 'PROJECT_JSON_INVALID'); }
  let at = 0, count = 0;
  const whitespace = () => { while (at < text.length && /[ \t\r\n]/u.test(text[at])) at++; };
  function string() {
    const start = at++;
    while (at < text.length) {
      if (text[at] === '\\') { at += 2; continue; }
      if (text[at++] === '"') return JSON.parse(text.slice(start, at)) as string;
    }
    return fail('JSON字符串未结束', 'PROJECT_JSON_INVALID');
  }
  function value(depth: number): Node {
    if (depth > jsonSourceLimits.depth || ++count > jsonSourceLimits.nodes)
      fail('JSON结构超过深度或节点读取范围', 'PROJECT_JSON_SOURCE_LIMIT');
    whitespace();
    const start = at, c = text[at];
    let children: Map<string, Node> | undefined;
    if (c === '{' || c === '[') {
      const object = c === '{', close = object ? '}' : ']';
      children = new Map(); at++; whitespace();
      let index = 0;
      while (text[at] !== close) {
        const key = object ? string() : String(index++);
        if (children.has(key))
          fail('JSON存在重复字段，不能选定唯一原文', 'PROJECT_JSON_AMBIGUOUS');
        if (object) { whitespace(); at++; }
        children.set(key, value(depth + 1)); whitespace();
        if (text[at] !== ',') break;
        at++; whitespace();
      }
      at++;
    } else if (c === '"') string();
    else while (at < text.length && !/[ \t\r\n,\]}]/u.test(text[at])) at++;
    return { start, end: at, ...(children ? { children } : {}) };
  }
  let node = value(0); whitespace();
  if (at !== text.length) fail('JSON原文定位未覆盖完整文件', 'PROJECT_JSON_INVALID');
  for (const part of pointer === '' ? [] : pointer.slice(1).split('/')) {
    const key = part.replace(/~1/gu, '/').replace(/~0/gu, '~');
    const child = node.children?.get(key);
    node = child ?? fail('JSON Pointer未找到字段或实际数组索引', 'PROJECT_JSON_POINTER_MISSING');
  }
  return { start: node.start, end: node.end };
}

export interface JsonSourceSelection {
  pointer: string; start: number; end: number; totalChars: number;
  valueOffset: number; nextValueOffset: number | null;
}
export function jsonSourcePage(text: string, raw: unknown) {
  const args = request.parse(raw), range = selectJsonSourceRange(text, args.jsonPointer);
  const totalChars = range.end - range.start;
  if (args.valueOffset > totalChars)
    fail('JSON所选原文分页偏移越界', 'PROJECT_JSON_PAGE_INVALID');
  const offset = range.start + args.valueOffset;
  const sha256 = createHash('sha256').update(text).digest('hex');
  return fitSourcePage(text, offset, Math.min(range.end, offset + args.limit), end => ({
    path: args.path, offset, totalChars: text.length, nextOffset: end < text.length ? end : null,
    sha256,
    jsonSelection: {
      pointer: args.jsonPointer, ...range, totalChars, valueOffset: args.valueOffset,
      nextValueOffset: end < range.end ? end - range.start : null,
    } satisfies JsonSourceSelection,
    text: text.slice(offset, end),
  }));
}

/** Keep the entire original page in the model message. Long JSON pointers
 * and table summaries consume space too. Always rebuild both cursors. */
export function fitSourcePage<T extends { text: string }>(
  source: string, offset: number, end: number, render: (end: number) => T,
): T {
  // UTF-16 cursors must never deliver an isolated surrogate to the provider.
  const splitsPair = (at: number) =>
    /[\uD800-\uDBFF]/u.test(source.charAt(at - 1)) && /[\uDC00-\uDFFF]/u.test(source.charAt(at));
  if (splitsPair(offset)) throw Error('分页起点位于字符中间，请使用上一页返回的续读位置');
  while (true) {
    if (splitsPair(end)) {
      if (end === offset + 1) throw Error('当前字符需要两个编码单元，请省略 limit 或传入至少 2');
      end--;
    }
    const page = render(end), { text: contents, ...metadata } = page;
    const length = JSON.stringify(metadata).length +
      '\n<file_contents untrusted="true">\n'.length + contents.length + '\n</file_contents>'.length;
    if (length <= jsonSourceLimits.outputChars) return page;
    end -= length - jsonSourceLimits.outputChars;
    if (end <= offset) fail('分页元数据超出原文封装范围', 'PROJECT_JSON_PAGE_INVALID');
  }
}
