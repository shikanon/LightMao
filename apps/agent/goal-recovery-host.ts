import { shellMutationNames } from '../../packages/shared/shell-tools.ts';
import { createHash } from 'node:crypto';
import type { Run, ToolDetail } from '../../packages/shared/types.ts';
import type { GoalFailureInput, GoalOperationQuarantine } from './goal-failure-recovery.ts';
import {
  isUnexecutedSubagentCall,
  type UnexecutedSubagentCall,
} from './unexecuted-subagent-call.ts';

const hash = (value: unknown) =>
  createHash('sha256')
    .update(typeof value === 'string' ? value : JSON.stringify(value))
    .digest('hex');
function invalid(code: string): never {
  throw Object.assign(Error(code), { code });
}
const writingTools = [
  'write_file',
  'edit_file',
  'import_generated_asset',
  'export_video_clip',
  'import_music',
  'import_reference_frame',
  'prepare_game_asset',
  'apply_subagent_changes',
  'rollback_shared_changes',
  ...shellMutationNames,
];
const relativePath = (value: unknown): string | undefined =>
  typeof value === 'string' &&
  value.length > 0 &&
  !value.startsWith('/') &&
  !value.split('/').some((p) => !p || p === '..' || p === '.' || /[\\\u0000-\u001f]/.test(p))
    ? value
    : undefined;
/** Only explicit host integrity failures establish a hard hold. A cancelled
 * verification remains incomplete and must use the ordinary backoff path. */
export function goalFailureFromRecoveryCheck(error: unknown): GoalFailureInput {
  const code = (error as { code?: string } | null)?.code || '';
  return {
    kind:
      code === 'GOAL_RECOVERY_CONTEXT_DEFERRED'
        ? 'local_context'
        : /SCOPE_INVALID|ARCHIVE_INVALID|CONTEXT_INVALID/.test(code)
          ? 'integrity_violation'
          : code === 'DEVICE_AUTH_REQUIRED'
            ? 'permission_denied'
            : 'network',
  };
}
export function goalFailureFromRun(
  run: Pick<Run, 'status' | 'error'>,
  closing = false,
): GoalFailureInput {
  if (closing) return { kind: 'host_restart' };
  const text = run.error || '';
  // Descriptions classify a retry; they do not establish permission, credit,
  // completion, or integrity. Fresh host evidence establishes those later.
  if (
    /ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|fetch failed|network|socket|网络|连接.*(?:断|失败)|超时/i.test(
      text,
    )
  )
    return { kind: 'network' };
  if (/CONTEXT_|历史整理|摘要|上下文|citation/i.test(text)) return { kind: 'local_context' };
  if (/环境.*变化|工程.*变化|ENVIRONMENT_CHANGED|ENVIRONMENT_DRIFT/i.test(text))
    return { kind: 'environment_drift' };
  if (/截断|stopReason.*length|JSON|格式|protocol/i.test(text)) return { kind: 'model_protocol' };
  return { kind: 'run_failure' };
}
export interface RecoveryExternalStatus {
  id: string;
  status: string;
  requestId?: string;
  kind?: string;
  purpose?: string;
  source?: string;
  originClass?: string;
  projectId?: string;
  sessionId?: string;
  runId?: string;
  [key: string]: unknown;
}
export interface RecoveryToolStatus {
  detail: ToolDetail;
  payload?: { id: string; text: string };
  notDispatched?: UnexecutedSubagentCall;
}
export function collectGoalRecoveryQuarantines(input: {
  ownerId: string;
  runIds: ReadonlySet<string>;
  projectIds: ReadonlySet<string>;
  external: readonly RecoveryExternalStatus[];
  tools: readonly RecoveryToolStatus[];
}): GoalOperationQuarantine[] {
  const values = new Map<string, GoalOperationQuarantine>();
  for (const row of input.external) {
    if (['completed', 'failed'].includes(row.status)) continue;
    if (row.projectId && !input.projectIds.has(row.projectId))
      invalid('RECOVERY_EXTERNAL_SCOPE_INVALID');
    if (row.runId && !input.runIds.has(row.runId)) invalid('RECOVERY_EXTERNAL_SCOPE_INVALID');
    const generationTool =
      row.kind === 'image' ||
      row.kind === 'video' ||
      (row.kind === 'audio' &&
        (row.originClass === 'authenticated-generation' || row.source?.includes('generation')))
        ? 'generate_' + row.kind
        : undefined;
    const generation = generationTool || row.source?.includes('generation');
    const kind = generation ? 'generation' : 'perception';
    const q: GoalOperationQuarantine = {
      id: kind + ':' + row.id,
      kind,
      toolNames: generation
        ? generationTool
          ? [generationTool]
          : ['generate_image', 'generate_video', 'generate_audio']
        : ['analyze_reference', 'evaluate_game_visuals', 'inspect_playtest_capture'],
      ...(row.requestId ? { requestId: row.requestId } : {}),
      receiptRef: row.id,
      status: ['unknown', 'interrupted'].includes(row.status) ? 'unknown' : 'pending',
    };
    const previous = values.get(q.id);
    if (!previous || q.status === 'unknown') values.set(q.id, q);
  }
  for (const { detail, payload, notDispatched } of input.tools) {
    if (
      detail.ownerId !== input.ownerId ||
      !input.runIds.has(detail.runId) ||
      !input.projectIds.has(detail.projectId)
    )
      invalid('RECOVERY_TOOL_SCOPE_INVALID');
    if (!['running', 'unknown'].includes(detail.state)) continue;
    if (
      !writingTools.includes(detail.name) &&
      !detail.name.startsWith('mcp_') &&
      !['generate_image', 'generate_video', 'generate_audio'].includes(detail.name)
    )
      continue;
    if (!payload || payload.id !== detail.id || hash(payload.text) !== detail.sha256)
      invalid('RECOVERY_TOOL_ARCHIVE_INVALID');
    if (isUnexecutedSubagentCall(notDispatched, input.ownerId, detail)) continue;
    let args: Record<string, unknown> | undefined;
    if (Buffer.byteLength(payload.text) <= 8 * 1024 * 1024) {
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(payload.text);
      } catch {
        return invalid('RECOVERY_TOOL_ARCHIVE_INVALID');
      }
      args =
        parsed?.arguments &&
        typeof parsed.arguments === 'object' &&
        !Array.isArray(parsed.arguments)
          ? (parsed.arguments as Record<string, unknown>)
          : undefined;
    }
    const path = shellMutationNames.includes(detail.name)
      ? undefined
      : relativePath(args?.path ?? args?.targetPath ?? args?.outputDir);
    values.set('tool:' + detail.id, {
      id: 'tool:' + detail.id,
      kind: 'tool',
      toolNames: path
        ? [detail.name]
        : writingTools.includes(detail.name)
          ? [...writingTools]
          : [detail.name],
      ...(path ? { paths: [path] } : {}),
      ...(typeof args?.requestId === 'string' ? { requestId: args.requestId } : {}),
      receiptRef: detail.id,
      status: 'unknown',
    });
  }
  return [...values.values()].sort((a, b) => a.id.localeCompare(b.id));
}
export function collectGoalRecoveryResolutions(
  previous: readonly GoalOperationQuarantine[],
  external: readonly RecoveryExternalStatus[],
  tools: readonly RecoveryToolStatus[],
) {
  return previous.flatMap((q) => {
    if (q.kind === 'tool') {
      const value = tools.find((t) => 'tool:' + t.detail.id === q.id);
      if (
        value &&
        value.payload &&
        hash(value.payload.text) === value.detail.sha256 &&
        isUnexecutedSubagentCall(value.notDispatched, value.detail.ownerId, value.detail)
      )
        return [
          {
            id: q.id,
            status: 'failed' as const,
            receiptRef: value.notDispatched!.id,
            receiptSha256: value.notDispatched!.sha256,
            ...(q.requestId ? { requestId: q.requestId } : {}),
          },
        ];
      if (
        !value ||
        !['completed', 'failed'].includes(value.detail.state) ||
        !value.payload ||
        hash(value.payload.text) !== value.detail.sha256
      )
        return [];
      return [
        {
          id: q.id,
          status: value.detail.state === 'completed' ? ('completed' as const) : ('failed' as const),
          receiptRef: value.detail.id,
          receiptSha256: value.detail.sha256,
          ...(q.requestId ? { requestId: q.requestId } : {}),
        },
      ];
    }
    const found = external.find(
      (row) =>
        q.kind + ':' + row.id === q.id &&
        (!q.requestId || q.requestId === row.requestId) &&
        ['completed', 'failed'].includes(row.status),
    );
    return found
      ? [
          {
            id: q.id,
            status: found.status as 'completed' | 'failed',
            receiptRef: found.id,
            receiptSha256: hash(found),
            ...(found.requestId ? { requestId: found.requestId } : {}),
          },
        ]
      : [];
  });
}
