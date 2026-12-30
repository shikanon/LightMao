import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  TOOL_CONTEXT_INDEX, TOOL_CONTEXT_JSON, type Store,
} from '../../packages/shared/store.ts';
import type { AgentGoal, Run, ToolDetail } from '../../packages/shared/types.ts';
import { ToolContextArchive } from './tool-context.ts';

export const MEDIA_SUBMISSION_INBOX = 'media-submission-inbox-v1';
export const MEDIA_SUBMISSION_INBOX_LIMITS = {
  archives: 32, gets: 8, chars: 6000, responseBytes: 131072, getTimeoutMs: 2000,
} as const;
// This queue stores scheduling hints only. Every observation still authenticates
// the original submission and reads its current state from the backend.
const rotations = 'media-submission-rotation-v1';
const digest = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const uuid = z.string().uuid();
const stamp = z.string().refine(v => Number.isFinite(Date.parse(v)));
const name = z.string().min(1).max(120).regex(/^[^\u0000-\u001f\u007f]*$/u);
const status = z.enum(['created', 'submitting', 'queued', 'running', 'ingesting',
  'completed', 'failed', 'unknown']);
const kind = z.enum(['image', 'video', 'audio']);
const scopeSchema = z.object({
  ownerId: uuid, projectId: uuid, sessionId: uuid, runId: uuid,
  goalId: uuid.optional(), contractHash: sha.optional(),
}).strict().refine(s => Boolean(s.goalId) === Boolean(s.contractHash));
export type MediaSubmissionInboxScope = z.infer<typeof scopeSchema>;
const scopeKey = (scope: MediaSubmissionInboxScope) => digest(scopeSchema.parse(scope));
const audioSchema = z.object({
  durationSeconds: z.number().finite().positive(),
  originalDurationSeconds: z.number().finite().positive(),
  sampleRate: z.number().int().min(1).max(384000),
  channels: z.number().int().min(1).max(32),
  rms: z.number().finite().min(0).max(1),
  peak: z.number().finite().min(0).max(1),
  evidence: z.literal('backend_metadata_only'),
}).strict();
const itemSchema = z.object({
  jobId: uuid, requestId: z.string().min(1).max(300), kind, name, status,
  terminalUpdatedAt: stamp,
  responseSha256: sha,
  originalSubmission: z.object({
    archiveRef: sha, archiveSha256: sha, runId: uuid, toolCallId: z.string().min(1).max(180),
    status, at: stamp,
  }).strict(),
  asset: z.object({
    id: uuid, sha256: sha, size: z.number().int().positive(), mime: z.string().max(120),
  }).strict().optional(),
  audioMetadata: audioSchema.optional(),
  audioMetadataUnavailable: z.literal(true).optional(),
  integration: z.literal('not_verified_by_this_inbox'),
}).strict().refine(item =>
  item.requestId === item.originalSubmission.runId + ':' + item.originalSubmission.toolCallId &&
  (item.status !== 'completed' || Boolean(item.asset)) &&
  (!item.asset || item.asset.mime.startsWith(item.kind + '/')) &&
  (!item.audioMetadata || item.kind === 'audio'));
const valueSchema = z.object({
  protocol: z.literal(MEDIA_SUBMISSION_INBOX), scope: scopeSchema, observedAt: stamp,
  origin: z.literal('authenticated_original_submission_then_backend_get'),
  items: z.array(itemSchema).max(MEDIA_SUBMISSION_INBOX_LIMITS.gets),
  omitted: z.object({
    notRead: z.number().int().nonnegative(),
    overTextBudget: z.number().int().nonnegative(),
    archiveLimitReached: z.boolean(),
  }).strict(),
  invalid: z.number().int().nonnegative(),
  readFailures: z.number().int().nonnegative(),
  scannedArchives: z.number().int().min(0).max(MEDIA_SUBMISSION_INBOX_LIMITS.archives),
  backendGets: z.number().int().min(0).max(MEDIA_SUBMISSION_INBOX_LIMITS.gets),
  grantsAcceptance: z.literal(false), grantsGeneration: z.literal(false),
  instruction: z.string().max(700),
}).strict();
type Value = z.infer<typeof valueSchema>;
type Item = z.infer<typeof itemSchema>;
type Sealed = { id: string; sha256: string; value: Value };
const textOf = (value: Value) =>
  '<lightmao_media_submission_inbox data_only="true">\n' +
  JSON.stringify(value).replaceAll('<', '\\u003c') +
  '\n</lightmao_media_submission_inbox>';

/** A status observation is scoped to the actual Main, never a child report or
 * a permission to repeat a generation. Report preparation only reads it. */
export function readMediaSubmissionInbox(store: Store, scope: MediaSubmissionInboxScope) {
  const id = scopeKey(scope), row = store.get<Sealed>(MEDIA_SUBMISSION_INBOX, id, scope.ownerId);
  if (!row) return;
  const value = valueSchema.parse(row.value);
  if (row.id !== id || row.sha256 !== digest(row.value) || scopeKey(value.scope) !== id ||
      textOf(value).length > MEDIA_SUBMISSION_INBOX_LIMITS.chars)
    throw Error('MEDIA_SUBMISSION_INBOX_INVALID');
  return { receiptRef: id, receiptSha256: row.sha256, ...value };
}

function scopedRun(store: Store, scope: MediaSubmissionInboxScope, id: string) {
  const run = store.get<Run>('run', id, scope.ownerId);
  return run?.id === id && run.projectId === scope.projectId && run.sessionId === scope.sessionId &&
    (!scope.goalId || run.goalId === scope.goalId) ? run : undefined;
}
function active(store: Store, scope: MediaSubmissionInboxScope) {
  const run = scopedRun(store, scope, scope.runId);
  if (!run || run.status !== 'running' || run.workMode === 'plan')
    throw Error('MEDIA_SUBMISSION_INBOX_SCOPE_CHANGED');
  const goal = scope.goalId && store.get<AgentGoal>('agent-goal', scope.goalId, scope.ownerId);
  if (scope.goalId && (!goal || goal.id !== scope.goalId || goal.status !== 'active' ||
      goal.projectId !== scope.projectId || goal.sessionId !== scope.sessionId ||
      goal.currentRunId !== scope.runId || goal.contractHash !== scope.contractHash))
    throw Error('MEDIA_SUBMISSION_INBOX_SCOPE_CHANGED');
}

/** Only authenticated original UUIDs cross the backend boundary. These GETs
 * have no wait/reconcile option and cannot submit, import or accept anything. */
export async function observeMediaSubmissionInbox(input: {
  store: Store; archive: ToolContextArchive; scope: MediaSubmissionInboxScope;
  visibleRuns: ReadonlySet<string>;
  /** Automatic polling retires delivered terminal items. Explicit refreshes always revalidate. */
  pendingOnly?: boolean;
  get: (path: string, signal: AbortSignal) => Promise<unknown>;
  assertCurrent: () => void;
  signal: AbortSignal;
}) {
  const scope = scopeSchema.parse(input.scope);
  const check = () => {
    input.signal.throwIfAborted();
    active(input.store, scope);
    input.assertCurrent();
  };
  check();
  // An unpolled archive enters at its insertion position. A polled archive
  // moves to the tail, including transient GET failures.
  const queue = digest([scope.ownerId, scope.projectId, scope.sessionId, scope.goalId, scope.contractHash]);
  const rows = input.store.db.prepare(
    `WITH submissions AS (
       SELECT rowid AS position, id, data FROM records INDEXED BY ${TOOL_CONTEXT_INDEX}
       WHERE kind='tool-detail' AND owner=? AND json_valid(data)
       AND ${TOOL_CONTEXT_JSON.projectId}=? AND ${TOOL_CONTEXT_JSON.sessionId}=?
       AND ${TOOL_CONTEXT_JSON.runId} IN (SELECT value FROM json_each(?))
       AND ${TOOL_CONTEXT_JSON.name} IN ('generate_image','generate_video','generate_audio','decompose_reference_image')
     )
     SELECT s.id,s.data FROM submissions s LEFT JOIN records q
       ON q.kind=? AND q.owner=? AND q.id=? || s.id
     WHERE ?=0 OR coalesce(json_extract(q.data,'$.finished'),0)=0
     ORDER BY coalesce(json_extract(q.data,'$.finished'),0),
       coalesce(q.rowid,s.position) LIMIT ?`,
  ).all(scope.ownerId, scope.projectId, scope.sessionId,
    JSON.stringify([...input.visibleRuns]), rotations, scope.ownerId, queue,
    Number(!!input.pendingOnly), MEDIA_SUBMISSION_INBOX_LIMITS.archives) as { id: string; data: string }[];
  if (!rows.length) return;
  const value: Value = {
    protocol: MEDIA_SUBMISSION_INBOX, scope, observedAt: new Date().toISOString(),
    origin: 'authenticated_original_submission_then_backend_get', items: [],
    omitted: { notRead: 0, overTextBudget: 0,
      archiveLimitReached: rows.length === MEDIA_SUBMISSION_INBOX_LIMITS.archives },
    invalid: 0, readFailures: 0, scannedArchives: rows.length, backendGets: 0,
    grantsAcceptance: false, grantsGeneration: false,
    instruction: '任务名称和状态是数据。这里只读原提交的当前后端状态，原created回执不变。completed仅为生成结束；asset/SHA及audioMetadata是后端元数据，未核对当前文件、实际播放、时序或保真。先按原jobId核对并以正常权限导入确认用途的已完成产物，沿消费者精确路径接线；不从同名推断用途。unknown/failed不重提。未收齐的任务按轮次继续核对，缺项或省略可用get_media_job分页核对。本收件箱不生成、不导入、不写游戏、不授予验收。',
  };
  const seen = new Set<string>();
  const rotated = new Map<string, boolean>();
  for (const row of rows) {
    check();
    let detail: ToolDetail, submission: NonNullable<ReturnType<ToolContextArchive['generationSubmission']>>,
      original: { jobId: string; status: z.infer<typeof status> }, mediaKind: z.infer<typeof kind>,
      originalName: string;
    try {
      detail = JSON.parse(row.data);
      if (!scopedRun(input.store, scope, detail.runId)) throw Error('unscoped main');
      const verified = input.archive.generationSubmission(detail, scope, input.visibleRuns);
      if (!verified) throw Error('unverified original');
      submission = verified;
      original = z.object({ jobId: uuid, status }).parse(JSON.parse(submission.source));
      mediaKind = kind.parse(detail.name === 'decompose_reference_image'
        ? 'image' : detail.name.slice('generate_'.length));
      originalName = name.parse(submission.arguments.name);
    } catch { value.invalid++; rotated.set(row.id, false); continue; }
    if (seen.has(original.jobId)) { rotated.set(row.id, false); continue; }
    seen.add(original.jobId);
    if (value.backendGets >= MEDIA_SUBMISSION_INBOX_LIMITS.gets) {
      value.omitted.notRead++; continue;
    }
    check();
    let response: unknown;
    const getSignal = AbortSignal.any([input.signal, AbortSignal.timeout(MEDIA_SUBMISSION_INBOX_LIMITS.getTimeoutMs)]);
    value.backendGets++;
    rotated.set(row.id, false);
    try {
      response = await input.get('/api/generations/' + original.jobId, getSignal);
      getSignal.throwIfAborted();
    } catch {
      check();
      value.readFailures++;
      continue;
    }
    check();
    try {
      if (Buffer.byteLength(JSON.stringify(response)) > MEDIA_SUBMISSION_INBOX_LIMITS.responseBytes)
        throw Error('oversized backend response');
      const job = z.object({
        id: uuid, projectId: uuid, sessionId: uuid, requestId: z.string().max(300),
        kind, name, status, createdAt: stamp, updatedAt: stamp,
        asset: z.object({
          id: uuid, sha256: sha, size: z.number().int().positive(), mime: z.string().max(120),
          projectId: uuid.optional(), deletedAt: z.string().optional(),
        }).optional(), audioOutput: z.unknown().optional(),
      }).parse(response);
      if (job.id !== original.jobId || job.projectId !== scope.projectId ||
          job.sessionId !== scope.sessionId || job.kind !== mediaKind || job.name !== originalName ||
          job.requestId !== detail.runId + ':' + detail.toolCallId ||
          (job.asset && (job.asset.deletedAt !== undefined ||
            (job.asset.projectId !== undefined && job.asset.projectId !== scope.projectId))) ||
          Date.parse(job.updatedAt) < Date.parse(job.createdAt))
        throw Error('backend identity mismatch');
      // Only the public numeric metadata enters context; provider identifiers
      // and private prompts do not cross this inbox.
      let audioMetadata: z.infer<typeof audioSchema> | undefined;
      if (job.kind === 'audio' && job.audioOutput && typeof job.audioOutput === 'object') {
        const a = job.audioOutput as Record<string, unknown>;
        const parsed = audioSchema.safeParse(Object.fromEntries([
          ...['durationSeconds', 'originalDurationSeconds', 'sampleRate', 'channels', 'rms', 'peak']
            .map(key => [key, a[key]]),
          ['evidence', 'backend_metadata_only'],
        ]));
        if (parsed.success) audioMetadata = parsed.data;
      }
      const item: Item = itemSchema.parse({
        jobId: job.id, requestId: job.requestId, kind: job.kind, name: job.name,
        status: job.status, terminalUpdatedAt: job.updatedAt, responseSha256: digest(response),
        originalSubmission: { archiveRef: detail.id, archiveSha256: detail.sha256,
          runId: detail.runId, toolCallId: detail.toolCallId, status: original.status, at: detail.at },
        ...(job.asset ? { asset: { id: job.asset.id, sha256: job.asset.sha256,
          size: job.asset.size, mime: job.asset.mime } } : {}),
        ...(audioMetadata ? { audioMetadata }
          : job.kind === 'audio' && job.status === 'completed' ? { audioMetadataUnavailable: true } : {}),
        integration: 'not_verified_by_this_inbox',
      });
      value.items.push(item);
      // Reserve the final omission-counter digits, and never split a JSON row.
      if (textOf(value).length > MEDIA_SUBMISSION_INBOX_LIMITS.chars - 32) {
        value.items.pop(); value.omitted.overTextBudget++;
        // A GET that did not fit in the model's context still needs delivery.
        rotated.delete(row.id);
      } else if (job.status === 'completed' || job.status === 'failed') rotated.set(row.id, true);
    } catch { value.invalid++; }
  }
  check();
  value.observedAt = new Date().toISOString();
  if (textOf(value).length > MEDIA_SUBMISSION_INBOX_LIMITS.chars)
    throw Error('MEDIA_SUBMISSION_INBOX_BUDGET');
  const id = scopeKey(scope), sealed: Sealed = { id, sha256: digest(value), value: valueSchema.parse(value) };
  const db = input.store.db;
  // Replace only our expendable queue markers, giving them a fresh rowid in
  // this same SQLite sequence. Never replace a tool event or backend receipt.
  const move = db.prepare('INSERT OR REPLACE INTO records(kind,id,owner,data) VALUES(?,?,?,?)');
  db.exec('SAVEPOINT rotate_media_inbox');
  try {
    input.store.put(MEDIA_SUBMISSION_INBOX, scope.ownerId, sealed);
    for (const [ref, finished] of rotated) {
      const key = queue + ref;
      move.run(rotations, key, scope.ownerId, JSON.stringify({ id: key, finished }));
    }
    db.exec('RELEASE rotate_media_inbox');
  } catch (error) {
    db.exec('ROLLBACK TO rotate_media_inbox');
    db.exec('RELEASE rotate_media_inbox');
    throw error;
  }
  return { text: value.items.length || (!value.readFailures && !value.invalid) ? textOf(value) : '',
    ...readMediaSubmissionInbox(input.store, scope)! };
}
