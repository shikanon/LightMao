import { createHash } from 'node:crypto';
import type { Store } from '../../packages/shared/store.ts';
import type { GamePreview, ToolDetail } from '../../packages/shared/types.ts';
import { engineSnapshotLimits, type EngineSnapshot } from './engine-snapshot.ts';

const digest = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const sha = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/u.test(v);
const fail = (): never => { throw Object.assign(Error('预览源码观察来源不符'), { statusCode: 404 }); };
type Scope = { ownerId: string; projectId: string; sessionId: string; runId: string };

/** Per-invocation native metadata: a reused server still fingerprints current
 * source. Mutable preview liveness/touch times are not capture provenance. */
export function previewSourceReceipt(
  scope: Scope, toolCallId: string, args: unknown, preview: GamePreview, observedAt: string,
) {
  return {
    protocol: 'game-preview-source-v1', ...scope, toolCallId,
    previewId: preview.id, sourceSha256: preview.sourceSha256,
    toolArgumentsSha256: digest(args), resultSha256: digest(preview), observedAt,
  };
}

/** Only builtin successful current-preview receipts acquire source lineage.
 * Legacy receipts have no invocation bound and stay ordinary history. */
export function previewDiagnosticSource(
  store: Store, scope: Scope, visibleRuns: ReadonlySet<string>, detail: ToolDetail,
  args: Record<string, unknown>, value: Record<string, any>, metadata: unknown,
): { observedAt: string; files: EngineSnapshot['files'] } | undefined {
  if (detail.name !== 'start_game_preview' || detail.state !== 'completed' || detail.isError ||
      metadata === undefined) return;
  const receipt = metadata as ReturnType<typeof previewSourceReceipt>;
  const expected = ['protocol', 'ownerId', 'projectId', 'sessionId', 'runId', 'toolCallId',
    'previewId', 'sourceSha256', 'toolArgumentsSha256', 'resultSha256', 'observedAt'];
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt) ||
      Object.keys(receipt).length !== expected.length || expected.some(k => !Object.hasOwn(receipt, k)) ||
      receipt.protocol !== 'game-preview-source-v1' ||
      receipt.ownerId !== scope.ownerId || receipt.projectId !== scope.projectId ||
      receipt.sessionId !== scope.sessionId || receipt.runId !== detail.runId ||
      !visibleRuns.has(receipt.runId) || receipt.toolCallId !== detail.toolCallId ||
      receipt.previewId !== value.id || !sha(receipt.sourceSha256) ||
      receipt.sourceSha256 !== value.sourceSha256 || receipt.toolArgumentsSha256 !== digest(args) ||
      receipt.resultSha256 !== digest(value) ||
      typeof receipt.observedAt !== 'string' || !Number.isFinite(Date.parse(receipt.observedAt)) ||
      Date.parse(receipt.observedAt) > Date.parse(detail.at) ||
      value.projectId !== scope.projectId || value.sessionId !== scope.sessionId ||
      value.runId !== detail.runId || value.purpose !== 'agent' || value.historicalPlaytestId !== undefined ||
      Object.keys(args).some(k => k !== 'entry') ||
      args.entry !== undefined && typeof args.entry !== 'string' ||
      value.entry !== (args.entry ?? 'index.html')) return fail();
  const preview = store.get<GamePreview & {
    ownerId: string; snapshot: EngineSnapshot;
  }>('game-preview', receipt.previewId, scope.ownerId);
  if (!preview || preview.id !== receipt.previewId || preview.ownerId !== scope.ownerId ||
      preview.projectId !== scope.projectId || preview.sessionId !== scope.sessionId ||
      preview.sourceSha256 !== receipt.sourceSha256 || preview.entry !== value.entry ||
      preview.createdAt !== value.createdAt || preview.historicalPlaytestId !== undefined) return fail();
  const snapshot = preview.snapshot;
  if (!snapshot || snapshot.sha256 !== receipt.sourceSha256 || !Array.isArray(snapshot.files) ||
      snapshot.files.length > engineSnapshotLimits.files || digest(snapshot.files) !== snapshot.sha256 ||
      snapshot.files.some((f, i, files) => !f || typeof f.path !== 'string' || !f.path ||
        f.path.length > 400 || /[\\:\u0000-\u001f\u007f]/u.test(f.path) ||
        f.path.split('/').length > 17 || f.path.split('/').some(p => !p || p === '.' || p === '..') ||
        !sha(f.sha256) || !Number.isSafeInteger(f.bytes) || f.bytes < 0 ||
        f.bytes > engineSnapshotLimits.file || i > 0 && files[i - 1].path >= f.path) ||
      !snapshot.files.some(f => f.path === value.entry) ||
      snapshot.totalBytes !== snapshot.files.reduce((s, f) => s + f.bytes, 0) ||
      snapshot.totalBytes > engineSnapshotLimits.bytes) return fail();
  return { observedAt: receipt.observedAt, files: snapshot.files };
}
