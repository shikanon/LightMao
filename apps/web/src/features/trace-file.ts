import type { ToolDetail, ToolDetailPage } from '../../../../packages/shared/types';

export const changedFileTools = new Set(['write_file', 'edit_file', 'delete_file', 'apply_patch']);

// Tool call ids originate at the provider. Reject unusable path segments and
// keep the ordinary archive available when a legacy id cannot be encoded.
export function fileChangePath(detail: ToolDetail) {
  if (!changedFileTools.has(detail.name) || detail.state === 'running' ||
      !detail.toolCallId || /^\.{1,2}$/.test(detail.toolCallId)) return;
  try {
    return `/local/runs/${encodeURIComponent(detail.runId)}/file-changes/${encodeURIComponent(detail.toolCallId)}`;
  } catch {
    return;
  }
}

export type TraceFile = {
  path: string;
  blocks: { label: string; text: string }[];
  notice?: string;
};

// Only assemble bounded, contiguous pages from the same immutable archive.
// Keep the paged raw view available for unrelated tools and oversized calls.
export async function traceFile(
  first: ToolDetailPage,
  next: (offset: number) => Promise<ToolDetailPage>,
): Promise<TraceFile | undefined> {
  const { detail, totalChars } = first;
  if (!['read_file', 'write_file', 'edit_file', 'apply_patch'].includes(detail.name) ||
      totalChars > 192 * 1024 || first.offset !== 0) return;
  let raw = first.text, offset = first.nextOffset;
  while (offset !== null) {
    if (offset !== raw.length || offset >= totalChars) return;
    const page = await next(offset);
    if (page.detail.sha256 !== detail.sha256 || page.detail.id !== detail.id ||
        page.totalChars !== totalChars || page.offset !== offset || !page.text) return;
    raw += page.text;
    offset = page.nextOffset;
  }
  if (raw.length !== totalChars) return;
  const { arguments: args, result } = JSON.parse(raw);
  const applied = detail.state === 'completed' && !detail.isError;
  if (detail.name === 'apply_patch' && typeof args?.patch === 'string')
    return { path: 'apply_patch', blocks: [{ label: applied ? '补丁内容' : '拟应用补丁', text: args.patch }] };
  if (typeof args?.path !== 'string') return;
  const path = args.path;
  if (detail.name === 'read_file') {
    const body = result?.content?.[0]?.text;
    if (detail.isError || typeof body !== 'string') return;
    if (!result.details?.filePage)
      return { path, blocks: [{ label: '读取内容', text: body }] };
    const match = /^[^\n]+\n<file_contents untrusted="true">\n([\s\S]*)\n<\/file_contents>$/.exec(body);
    if (!match) return;
    const { offset, totalChars } = result.details.inspection || {};
    const label = offset || match[1].length < totalChars ? '读取片段' : '读取内容';
    return { path, blocks: [{ label, text: match[1] }] };
  }
  const missing = [...detail.summary.matchAll(/dependency:([^:,]+):dependency-not-completed/g)]
    .map(m => m[1]);
  const notice = detail.isError && detail.summary.startsWith('执行前依赖校准失败')
    ? (missing.length ? '前置步骤 ' + [...new Set(missing)].join('、') + ' 尚未完成。' : '') +
      '依赖检查未通过，本次未写入文件。'
    : undefined;
  if (detail.name === 'write_file' && typeof args.content === 'string') {
    return { path, notice, blocks: [{ label: applied ? '写入内容' : '拟写入内容', text: args.content }] };
  }
  if (detail.name !== 'edit_file') return;
  const edits: { oldText: string; newText: string }[] = Array.isArray(args.edits) ? args.edits : [args];
  if (!edits.length || edits.length > 8 || edits.some(edit =>
    typeof edit?.oldText !== 'string' || typeof edit.newText !== 'string')) return;
  return { path, notice, blocks: edits.flatMap((edit, i) => {
    const prefix = edits.length === 1 ? '' : (i + 1) + ' · ';
    return [
      { label: prefix + '原片段', text: edit.oldText },
      { label: prefix + (applied ? '替换内容' : '拟替换内容'), text: edit.newText },
    ];
  }) };
}
