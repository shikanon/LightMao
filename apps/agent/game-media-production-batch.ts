import { createHash } from 'node:crypto';
import { z } from 'zod';
import { Store, TOOL_CONTEXT_INDEX, TOOL_CONTEXT_JSON } from '../../packages/shared/store.ts';
import type { ToolDetail } from '../../packages/shared/types.ts';
import type { SubAgentTask } from '../../packages/shared/collaboration.ts';
import type { EngineSnapshot } from './engine-snapshot.ts';
import type { IsolatedExecutor } from './isolation.ts';
import { isGameAssetHandoffManifest } from './game-asset-handoff-format.ts';

export const gameMediaProductionBatchVersion = 'game-media-production-batch-v1';
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const hash = z.string().regex(/^[a-f0-9]{64}$/u);
const kind = z.enum(['audio', 'image', 'video']);
const status = z.enum(['created', 'submitting', 'queued', 'running', 'ingesting', 'completed', 'failed', 'unknown', 'cancelled']);
const identity = z.object({
  jobId: z.uuid(), kind, status,
  source: z.enum(['seed-audio-generation-task', 'ark-generation-task']),
  assetId: z.uuid().optional(), sha256: hash.optional(),
  sourceReferenceAssetId: z.uuid().optional(), sourceReferenceSha256: hash.optional(),
});
const material = identity.extend({
  name: z.string().trim().min(1).max(180),
  remaining: z.array(z.string().trim().min(1).max(240)).max(8),
}).strict().refine(v => (v.assetId === undefined) === (v.sha256 === undefined) &&
  (v.sourceReferenceAssetId === undefined) === (v.sourceReferenceSha256 === undefined) &&
  (v.status !== 'completed' || !!v.assetId), '媒体身份或完成产物不完整');
const batch = z.object({
  version: z.literal(gameMediaProductionBatchVersion), grantsAcceptance: z.literal(false),
  materials: z.array(material).min(1).max(64),
}).strict().refine(v => new Set(v.materials.map(m => m.jobId)).size === v.materials.length,
  '同批媒体任务重复');
type Identity = z.infer<typeof identity>;
type Observation = Identity & {
  observedAt: string; toolDetailRef: string; toolDetailSha256: string; runId: string;
  errorPreview?: string;
};
export interface GameMediaProductionBatch {
  path: string; sha256: string; version: typeof gameMediaProductionBatchVersion;
  materials: (Observation & { name: string; remaining: string[]; verification: 'receipt-only' })[];
  grantsAcceptance: false;
}
function must(value: unknown, message: string): asserts value { if (!value) throw Error(message); }
const covers = (task: SubAgentTask, path: string) =>
  task.writePaths.some(scope => scope === path || scope.endsWith('/') && path.startsWith(scope));

/** Query the child's original execution archives, never its authored memory.
 * Latest observations can remain unknown/failed; they do not become candidates.
 * No provider request, new capability, visual QA or acceptance is granted. */
function observations(options: {
  store: Store; owner: string; task: SubAgentTask; runs: ReadonlySet<string>;
}, jobs: ReadonlySet<string>) {
  const found = new Map<string, Observation>();
  const p = TOOL_CONTEXT_JSON;
  const rows = options.store.db.prepare(`SELECT id,data FROM records INDEXED BY ${TOOL_CONTEXT_INDEX}
    WHERE kind='tool-detail' AND owner=? AND json_valid(data)=1 AND ${p.projectId}=? AND ${p.sessionId}=?
    AND ${p.runId} IN(SELECT value FROM json_each(?))
    AND ${p.name} IN('generate_image','generate_video','generate_audio','get_media_job','wait_media_job')
    ORDER BY rowid`).all(options.owner, options.task.id, options.task.id, JSON.stringify([...options.runs]));
  for (const row of rows) {
    const detail = JSON.parse(String(row.data)) as ToolDetail;
    must(detail.id === row.id && detail.ownerId === options.owner &&
      detail.projectId === options.task.id && detail.sessionId === options.task.id &&
      options.runs.has(detail.runId) &&
      detail.id === sha(`${detail.projectId}\0${detail.runId}\0${detail.toolCallId}`),
    '媒体制作原工具归档范围不符');
    if (!['completed', 'failed'].includes(detail.state)) continue;
    const payload = options.store.get<{ text: string }>('tool-payload', detail.id, options.owner);
    must(payload && sha(payload.text) === detail.sha256, '媒体制作原工具归档哈希不符');
    const raw = JSON.parse(payload.text);
    const content = raw.result?.content;
    if (!Array.isArray(content)) continue;
    let data: Record<string, any>;
    try { data = JSON.parse(content.filter(c => c.type === 'text').map(c => c.text ?? '').join('\n')); }
    catch { continue; }
    if (!data || !jobs.has(data.jobId)) continue;
    const submit = detail.name.startsWith('generate_');
    // Prompt preflight and network errors are not media observations.
    if (data.outcome || !status.safeParse(data.status).success) continue;
    const mediaKind = submit ? detail.name.slice('generate_'.length) : data.kind;
    must(kind.safeParse(mediaKind).success && raw.isError === detail.isError &&
      (!detail.isError || !submit && ['failed', 'unknown'].includes(data.status)) &&
      (!submit || !raw.result?.details?.failed) &&
      (submit || data.source === (mediaKind === 'audio' ? 'seed-audio-generation-task' : 'ark-generation-task')) &&
      (submit || raw.arguments?.jobId === data.jobId || typeof raw.arguments?.requestId === 'string'),
    '媒体制作原回执来源或任务不符');
    const parsed = identity.safeParse({
      jobId: data.jobId, kind: mediaKind, status: data.status,
      source: mediaKind === 'audio' ? 'seed-audio-generation-task' : 'ark-generation-task',
      ...(data.asset ? { assetId: data.asset.id, sha256: data.asset.sha256 } : {}),
      ...(data.sourceReferenceAssetId ? { sourceReferenceAssetId: data.sourceReferenceAssetId } : {}),
      ...(data.sourceReferenceSha256 ? { sourceReferenceSha256: data.sourceReferenceSha256 } : {}),
    });
    must(parsed.success && z.iso.datetime().safeParse(detail.at).success, '媒体制作原回执身份不完整');
    const previous = found.get(data.jobId);
    must(!previous || previous.kind === mediaKind, '媒体制作原任务类型冲突');
    if (previous && previous.observedAt > detail.at) continue;
    found.set(data.jobId, { ...parsed.data, observedAt: detail.at, toolDetailRef: detail.id,
      toolDetailSha256: detail.sha256, runId: detail.runId,
      ...(['failed', 'unknown'].includes(data.status) && typeof data.error === 'string'
        ? { errorPreview: data.error.slice(0, 160) } : {}) });
  }
  return found;
}

/** Independently authored manifests preserve receipt identity, not checked
 * visual status. Every new manifest must use either native visual handoff or
 * this explicit data protocol; unchanged historical manifests remain read-only. */
export async function readGameMediaProductionBatches(options: {
  store: Store; owner: string; task: SubAgentTask; runs: ReadonlySet<string>;
  root: string; executor: Pick<IsolatedExecutor, 'file'>;
}, current: EngineSnapshot, base: EngineSnapshot, handed: ReadonlySet<string>, signal?: AbortSignal) {
  const pending: { path: string; sha256: string; data: z.infer<typeof batch> }[] = [];
  for (const file of current.files.filter(file => covers(options.task, file.path) &&
    isGameAssetHandoffManifest(file.path) && !handed.has(file.path) &&
    !base.files.some(before => before.path === file.path && before.sha256 === file.sha256))) {
    signal?.throwIfAborted();
    const text = await options.executor.file<string>(options.root, false, 'read_file', { path: file.path }, signal);
    must(sha(text) === file.sha256 && Buffer.byteLength(text) === file.bytes, '媒体批次清单读取期间变化');
    const parsed = batch.safeParse(JSON.parse(text));
    must(parsed.success, '新素材清单须有原检查交接回执，或使用game-media-production-batch-v1媒体回执协议');
    pending.push({ path: file.path, sha256: file.sha256, data: parsed.data });
  }
  if (!pending.length) return [];
  const receipts = observations(options, new Set(pending.flatMap(b => b.data.materials.map(m => m.jobId))));
  return pending.sort((a, b) => a.path.localeCompare(b.path)).map<GameMediaProductionBatch>(item => ({
    path: item.path, sha256: item.sha256, version: gameMediaProductionBatchVersion,
    grantsAcceptance: false,
    materials: item.data.materials.map(declared => {
      const actual = receipts.get(declared.jobId);
      must(actual, '媒体批次没有本任务执行归档中的原始回执；保留原任务ID查询，不重提');
      for (const key of Object.keys(identity.shape) as (keyof Identity)[])
        must(actual[key] === declared[key], '媒体批次声明与最新原始回执身份、状态或来源不符');
      return { ...actual, name: declared.name, remaining: declared.remaining, verification: 'receipt-only' };
    }),
  }));
}
