import { isCanvasDocument, isWebDocument } from './artifacts.ts';
import { projectMediaKind, validProjectPath } from './media-canvas-state.ts';
import type { RunEvent, ToolDetail } from './types.ts';

// Host-issued absolute receipts and legacy project-relative paths only.
// Project tools and canvas inputs continue to enforce validProjectPath.
export function validDeliveryPath(path: unknown): path is string {
  if (typeof path !== 'string' || !path || path.length > 4096) return false;
  if (validProjectPath(path) && !/[:?#]/.test(path)) return true;
  const file = path.startsWith('/') && !path.startsWith('//') ? path.slice(1) :
    /^[A-Za-z]:[\\/]/.test(path) ? path.slice(3).replaceAll('\\', '/') :
    /^\\\\[^\\/]+\\[^\\/]+\\/.test(path) ? path.slice(2).replaceAll('\\', '/') : '';
  return !!file && !/[\\:?#\u0000-\u001f]/.test(file) &&
    file.split('/').every(part => part && part !== '.' && part !== '..');
}

function resultPath(path: unknown, root?: string) {
  if (!validDeliveryPath(path)) return;
  if (!root || !validProjectPath(path)) return path;
  const sep = root.includes('\\') ? '\\' : '/';
  const absolute = root.replace(/[\\/]$/, '') + sep + path.replaceAll('/', sep);
  return validDeliveryPath(absolute) && !validProjectPath(absolute) ? absolute : undefined;
}

export const missingReview =
  '最近一次评审尚未取得可用结果，不能沿用之前的评审。请按当前目标继续核对。';

export function outputKind(path: string) {
  if (isWebDocument(path)) return '网页';
  if (isCanvasDocument(path)) return '画布';
  const media = projectMediaKind(path);
  if (media) return media === 'video' ? '视频' : '图片';
  if (/\.(mp3|wav|m4a|aac|ogg)$/i.test(path)) return '音频';
  if (/\.(csv|tsv)$/i.test(path)) return '表格';
  if (/\.(pdf|docx|md|markdown|txt|srt|vtt)$/i.test(path)) return '文档';
}

export type RunResults = {
  files: { path: string; captured: boolean }[];
  issues: { tool: string; reason?: string; count: number }[];
};

type Receipt = Pick<
  ToolDetail,
  'name' | 'state' | 'isError' | 'argsSummary' | 'summary' | 'sourceMutation'
> & {
  deliveryRoot?: string;
  changes?: { path: string; deleted: boolean }[];
};

export const resultFileTools = [
  'write_file', 'edit_file', 'delete_file', 'apply_patch', 'promote_visual_candidate',
  'import_generated_asset', 'import_reference_frame', 'export_video_clip', 'import_music',
];

// Describe failed attempts, never infer a final verdict from their count. Do not
// forward tool output, arguments or the contents of a file to the result card.
function issueReason({ name, summary }: Receipt) {
  if (name === 'inspect_visual_frame' && summary.startsWith('截图理解需要本机FFmpeg'))
    return '缺少 FFmpeg，未能分析截图';
  if (name === 'review_visual_output' && summary.includes('模型输出未通过结构与证据校验'))
    return '评审回复未通过校验';
  if (name === 'write_file' && summary.startsWith('文件已存在，未覆盖'))
    return '文件已存在，未覆盖';
  if (summary.startsWith('Validation failed for tool')) return '操作参数不符合要求';
}

function targetPath(receipt: Receipt) {
  try {
    return JSON.parse(receipt.argsSummary)?.path;
  } catch {
    // Compact arguments can be truncated. Never try to reconstruct a partial path.
  }
}

export function liveRunResults(events: RunEvent[], runId?: string, deliveryRoot?: string) {
  if (!runId) return;
  const receipts: Receipt[] = [];
  for (const event of events) {
    if (event.type !== 'tool.finished' || event.runId !== runId) continue;
    const { detail, changes } = event.data as { detail?: ToolDetail; changes?: Receipt['changes'] };
    if (
      !detail ||
      detail.runId !== runId ||
      detail.name !== event.data.name ||
      detail.toolCallId !== event.data.toolCallId ||
      detail.isError !== !!event.data.isError
    )
      continue;
    receipts.push({ ...detail, changes, deliveryRoot });
  }
  return summarizeResults(receipts);
}

// Strings are paths verified by the host (shell outputs or completed goal evidence).
// Replay them alongside receipts so a later deletion also removes earlier rounds' outputs.
export function summarizeResults(receipts: Iterable<Receipt | string | {delivery:string; deleted:boolean}>, includeAllFiles = false): RunResults | undefined {
  const files = new Map<string, boolean>();
  const issues: RunResults['issues'] = [];
  function record(value: unknown, deleted: boolean, root?: string) {
    const path = resultPath(value, root);
    if (!path || (!includeAllFiles && !outputKind(path))) return;
    files.delete(path);
    if (!deleted) files.set(path, false);
  }
  for (const receipt of receipts) {
    if (typeof receipt === 'string') {
      if (!files.has(receipt)) record(receipt, false);
      continue;
    }
    if ('delivery' in receipt) {
      record(receipt.delivery, receipt.deleted);
      continue;
    }
    const { name, state, isError, sourceMutation } = receipt;
    if (isError || state === 'failed' || state === 'unknown') {
      const reason = issueReason(receipt);
      const same = issues.find((item) => item.tool === name && item.reason === reason);
      if (same) same.count++;
      else issues.push({ tool: name, reason, count: 1 });
      continue;
    }
    if (state !== 'completed') continue;
    if (name === 'capture_visual_output') {
      const path = resultPath(targetPath(receipt), receipt.deliveryRoot);
      if (path && files.has(path)) files.set(path, true);
      continue;
    }
    if (!resultFileTools.includes(name)) continue;
    // A patch can both add and delete files. Only its journal distinguishes the two.
    const targets = sourceMutation
      ? sourceMutation.effects.flatMap((effect) =>
          effect.protocol === 'project-file-effects-v1' && effect.outcome === 'completed'
            ? effect.paths
            : [],
        )
      : [targetPath(receipt)];
    const changes =
      receipt.changes ??
      (name === 'apply_patch'
        ? []
        : targets.map((path) => ({ path, deleted: name === 'delete_file' })));
    for (const { path, deleted } of changes) {
      // Tool arguments are not a host receipt for an absolute path.
      if (validProjectPath(path) && !/[:?#]/.test(path)) record(path, deleted, receipt.deliveryRoot);
    }
  }
  if (!files.size) return;
  // Latest write first within each group. A later README must not bury a page.
  const ordered = [...files]
    .reverse()
    .sort(([a], [b]) => Number(isWebDocument(b)) - Number(isWebDocument(a)));
  return { files: ordered.map(([path, captured]) => ({ path, captured })), issues };
}
