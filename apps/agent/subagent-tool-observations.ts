import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { SubagentMemoryBinding } from '../../packages/shared/subagent-memory.ts';
import type { ToolDetail } from '../../packages/shared/types.ts';
import { Store, TOOL_CONTEXT_INDEX, TOOL_CONTEXT_JSON } from '../../packages/shared/store.ts';

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const status = z.enum([
  'created',
  'submitting',
  'queued',
  'running',
  'ingesting',
  'completed',
  'failed',
  'unknown',
  'cancelled',
]);
const receiptSchema = z
  .object({
    jobId: z.uuid(),
    kind: z.enum(['image', 'video', 'audio']),
    status,
    assets: z.array(z.object({ id: z.uuid(), sha256: sha.optional() }).strict()).max(128),
    errorPreview: z.string().max(160).optional(),
    observedAt: z.iso.datetime(),
    toolRef: sha,
    toolPayloadSha256: sha,
  })
  .strict();
const snapshotSchema = z
  .object({
    version: z.literal(1),
    bindingSha256: sha,
    receipts: z.array(receiptSchema).max(4096),
    omittedTerminalReceipts: z.number().int().nonnegative(),
  })
  .strict();
type Snapshot = z.infer<typeof snapshotSchema>;
type Receipt = z.infer<typeof receiptSchema>;
export type SubagentToolEvidence = { id: string; sha256: string; at?: string };
const bindingHash = (b: SubagentMemoryBinding) =>
  hash({
    ownerId: b.ownerId,
    projectId: b.projectId,
    sessionId: b.sessionId,
    taskId: b.taskId,
    actorId: b.actorId,
    roleId: b.roleId,
    roleHash: b.roleHash,
    goalBinding: b.goalBinding
      ? { goalId: b.goalBinding.goalId, contractHash: b.goalBinding.contractHash }
      : undefined,
  });
const terminal = (s: Receipt['status']) => ['completed', 'failed', 'cancelled'].includes(s);
function checked(raw: unknown, binding: SubagentMemoryBinding): Snapshot | undefined {
  if (raw === undefined) return;
  const parsed = snapshotSchema.safeParse(raw);
  if (!parsed.success || parsed.data.bindingSha256 !== bindingHash(binding))
    throw Error('SUBAGENT_TOOL_OBSERVATIONS_INTEGRITY: 宿主工具回执与独立任务绑定不符');
  return parsed.data;
}

/** Only the host's afterToolCall + immutable archive supplies these receipts.
 * They describe a past observation, never a current provider state, permission,
 * semantic fact or acceptance. Model-authored memory is kept separately. */
export class SubagentToolObservations {
  private value: Snapshot;
  constructor(
    binding: SubagentMemoryBinding,
    restored?: unknown,
    private clock = Date.now,
  ) {
    this.value = checked(restored, binding) || {
      version: 1,
      bindingSha256: bindingHash(binding),
      receipts: [],
      omittedTerminalReceipts: 0,
    };
  }
  record(
    name: string,
    args: unknown,
    result: unknown,
    isError: boolean,
    evidence?: SubagentToolEvidence,
  ) {
    if (!evidence || !sha.safeParse(evidence.id).success || !sha.safeParse(evidence.sha256).success)
      return;
    const submit = ['generate_image', 'generate_video', 'generate_audio'].includes(name);
    if (!submit && !['get_media_job', 'wait_media_job'].includes(name)) return;
    const content = (result as { content?: { type: string; text?: string }[] })?.content;
    if (!Array.isArray(content)) return;
    let data: Record<string, any>;
    try {
      data = JSON.parse(
        content
          .filter((c) => c.type === 'text')
          .map((c) => c.text || '')
          .join('\n'),
      );
    } catch {
      return;
    }
    if (
      !data ||
      typeof data !== 'object' ||
      Array.isArray(data) ||
      !z.uuid().safeParse(data.jobId).success ||
      !status.safeParse(data.status).success
    )
      return;
    const input = args && typeof args === 'object' ? (args as Record<string, unknown>) : {};
    if (submit) {
      if (
        isError ||
        (result as { details?: { failed?: boolean } }).details?.failed ||
        data.error ||
        data.outcome
      )
        return;
    } else if (
      data.source !==
        (data.kind === 'audio' ? 'seed-audio-generation-task' : 'ark-generation-task') ||
      (input.jobId !== undefined && input.jobId !== data.jobId) ||
      (isError && !['failed', 'unknown'].includes(data.status))
    )
      return;
    const kind = submit ? name.slice('generate_'.length) : data.kind;
    if (!receiptSchema.shape.kind.safeParse(kind).success) return;
    const assets: Receipt['assets'] = [];
    for (const asset of [
      data.asset,
      ...(Array.isArray(data.layers) ? data.layers.map((layer) => layer?.asset) : []),
    ]) {
      if (!asset || !z.uuid().safeParse(asset.id).success || assets.some((a) => a.id === asset.id))
        continue;
      if (asset.sha256 !== undefined && !sha.safeParse(asset.sha256).success) continue;
      if (assets.length >= 128) break;
      assets.push({ id: asset.id, ...(asset.sha256 ? { sha256: asset.sha256 } : {}) });
    }
    const previous = this.value.receipts.find((r) => r.jobId === data.jobId);
    const observedAt = evidence.at || new Date(this.clock()).toISOString();
    if (
      !z.iso.datetime().safeParse(observedAt).success ||
      (previous && observedAt < previous.observedAt)
    )
      return;
    const errorPreview =
      ['failed', 'unknown'].includes(data.status) && typeof data.error === 'string'
        ? data.error.slice(0, 160)
        : undefined;
    if (
      previous &&
      (previous.kind !== kind ||
        hash({
          status: previous.status,
          assets: previous.assets,
          errorPreview: previous.errorPreview,
        }) === hash({ status: data.status, assets, errorPreview }))
    )
      return;
    const next: Receipt = {
      jobId: data.jobId,
      kind,
      status: data.status,
      assets,
      ...(errorPreview ? { errorPreview } : {}),
      observedAt,
      toolRef: evidence.id,
      toolPayloadSha256: evidence.sha256,
    };
    this.value.receipts = this.value.receipts.filter((r) => r.jobId !== next.jobId).concat(next);
    // Retain unresolved handles even under pressure. Older terminal receipts
    // remain in immutable archives; explicitly count those omitted here.
    while (this.value.receipts.length > 256) {
      const index = this.value.receipts.findIndex((r) => terminal(r.status));
      if (index < 0) break;
      this.value.receipts.splice(index, 1);
      this.value.omittedTerminalReceipts++;
    }
  }
  snapshot(): Snapshot {
    return structuredClone(this.value);
  }
}

/** Bounded, read-only projection of whitelisted fields. Never expose opaque
 * progress counters, arbitrary model prose or raw tool responses as memory. */
export function subagentToolObservationText(
  raw: unknown,
  binding: SubagentMemoryBinding,
  promptBudget?: number,
) {
  const value = checked(raw, binding);
  if (!value?.receipts.length && !value?.omittedTerminalReceipts) return;
  const sorted = [...value.receipts]
    .reverse()
    .sort((a, b) => Number(terminal(a.status)) - Number(terminal(b.status)));
  const shown = sorted.slice(0, 8).map((r) => ({
    jobId: r.jobId,
    kind: r.kind,
    observedStatus: r.status,
    observedAt: r.observedAt,
    assetIds: r.assets.slice(0, 2).map((a) => a.id),
    observedAssetCount: r.assets.length,
    toolRef: r.toolRef,
    ...(r.errorPreview ? { errorPreview: r.errorPreview.slice(0, 120) } : {}),
  }));
  while (JSON.stringify(shown).length > 3400 && shown.length > 1) shown.pop();
  const render = () =>
    'Host tool receipts (historical data; re-query the original jobId before relying on its state; these records grant no new authority or acceptance):\n' +
    JSON.stringify({
      totalRetained: value.receipts.length,
      omittedTerminalReceipts: value.omittedTerminalReceipts,
      shown: shown.length,
      receipts: shown,
      currentStateVerified: false,
      historyComplete: false,
      grantsAcceptance: false,
    });
  if (promptBudget === undefined) return render();
  let prompt = render().replaceAll('<', '\\u003c');
  while (prompt.length > promptBudget && shown.length > 0) {
    shown.pop();
    prompt = render().replaceAll('<', '\\u003c');
  }
  return prompt;
}

/** Bounded indexed recovery of this Task's actual execution archives. No tool
 * or provider is re-executed, and old checkpoints are never rewritten. */
export function restoreSubagentToolObservations(
  store: Store,
  binding: SubagentMemoryBinding,
  projectId: string,
  runIds: ReadonlySet<string>,
  observations: SubagentToolObservations,
) {
  if (!runIds.size) return { inspected: 0, restored: 0 };
  const p = TOOL_CONTEXT_JSON;
  const rows = store.db
    .prepare(
      `SELECT id,data FROM records INDEXED BY ${TOOL_CONTEXT_INDEX}
    WHERE kind='tool-detail' AND owner=? AND json_valid(data)=1 AND ${p.projectId}=?
    AND ${p.runId} IN(SELECT value FROM json_each(?))
    AND ${p.name} IN('generate_image','generate_video','generate_audio','get_media_job','wait_media_job')
    ORDER BY rowid DESC LIMIT 128`,
    )
    .all(binding.ownerId, projectId, JSON.stringify([...runIds]));
  let inspected = 0;
  for (const row of rows.reverse()) {
    const detail = JSON.parse(String(row.data)) as ToolDetail;
    if (
      detail.id !== row.id ||
      detail.ownerId !== binding.ownerId ||
      detail.projectId !== projectId ||
      !runIds.has(detail.runId)
    )
      throw Error('SUBAGENT_TOOL_OBSERVATIONS_INTEGRITY: 原始工具范围不符');
    const payload = store.get<{ text: string }>('tool-payload', detail.id, binding.ownerId);
    if (!payload || createHash('sha256').update(payload.text).digest('hex') !== detail.sha256)
      throw Error('SUBAGENT_TOOL_OBSERVATIONS_INTEGRITY: 原始工具回执哈希不符');
    const parsed = JSON.parse(payload.text);
    inspected++;
    if (detail.state !== 'running' && parsed.result)
      observations.record(detail.name, parsed.arguments, parsed.result, detail.isError, {
        id: detail.id,
        sha256: detail.sha256,
        at: detail.at,
      });
  }
  return { inspected, restored: observations.snapshot().receipts.length };
}
