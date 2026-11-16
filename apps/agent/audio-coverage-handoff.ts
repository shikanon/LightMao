import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Store } from '../../packages/shared/store.ts';
import type { AgentGoal, Run, ToolDetail } from '../../packages/shared/types.ts';
import { safeDiagnosticText } from '../../packages/shared/provider-error.ts';
import type { audioFidelityCoveragePage } from './audio-fidelity-coverage.ts';
import { audioContinuityDiagnosticPageSchema } from './audio-continuity-diagnostic.ts';

const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const hash = (value: unknown) => digest(JSON.stringify(value));
const kind = 'audio-coverage-status';
const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const count = z.number().int().nonnegative();
const span = z.object({ startSample: count, endSample: z.number().int().positive() })
  .strict().refine((item) => item.endSample > item.startSample);
const frameOrderPage = z.object({
  sampleRate: count, required: span, coveredIntervals: z.array(span).max(16),
  missingIntervals: z.array(span).max(16), totalCoveredIntervals: count, totalMissingIntervals: count,
}).strict();
export const audioCoverageStatusPageSchema = z.object({
  referenceId: z.uuid(), sourceVersion: sha, referenceVersion: sha,
  timelineReceiptId: sha, timelineReceiptSha256: sha,
  sampleRate: z.number().int().positive(),
  requiredIntervals: z.array(span).max(16),
  totalRequiredIntervals: count.optional(),
  referenceTiming: z.object({
    clock: z.literal('original-container-pts'), maximumSampleRoundingSeconds: z.literal(1 / 24000),
    nativeSampleRate: count, gaps: count, overlaps: count, semanticSynchronization: z.literal('unverified'),
    unobservedIntervals: z.array(span).max(16), totalUnobservedIntervals: count,
  }).strict().optional(),
  frameOrderCoverage: z.object({ native: frameOrderPage, parentPcm: frameOrderPage }).strict().optional(),
  frameOrderCoverageAuthority: z.literal('verified-original-frame-order-samples').optional(),
  coveredIntervals: z.array(span).max(16), missingIntervals: z.array(span).max(16),
  totalCoveredIntervals: count, totalMissingIntervals: count,
  reviews: z.array(z.object({
    jobId: z.uuid(), status: z.enum(['verified', 'unverified']),
    decision: z.enum(['faithful', 'revise', 'uncertain']).optional(),
    interval: span.optional(), reason: z.string().max(240).optional(),
  }).strict()).max(16),
  totalReviews: count, blockingReviewCount: count,
  offset: count.optional(),
  nextOffset: count.optional(), audioAssessmentRef: sha.optional(),
  verifiedVerdictJobCount: count.optional(),
  completeRecordedAudio: z.boolean(), wholeGameAcceptance: z.literal(false),
  coverageAuthority: z.literal('verified-current-source-native-audio-reviews-only'),
  outputContinuity: audioContinuityDiagnosticPageSchema.optional(),
}).strict().superRefine((page, ctx) => {
  if (page.coveredIntervals.length > page.totalCoveredIntervals ||
      (page.totalRequiredIntervals === undefined ? page.requiredIntervals.length !== 1
        : page.requiredIntervals.length > page.totalRequiredIntervals) ||
      page.missingIntervals.length > page.totalMissingIntervals ||
      page.reviews.length > page.totalReviews || page.blockingReviewCount > page.totalReviews ||
      page.completeRecordedAudio !== !!page.audioAssessmentRef ||
      (page.completeRecordedAudio && (page.totalMissingIntervals || page.blockingReviewCount ||
        !page.verifiedVerdictJobCount || page.frameOrderCoverage?.native.totalMissingIntervals ||
        page.frameOrderCoverage?.parentPcm.totalMissingIntervals)) ||
      !!page.frameOrderCoverage !== !!page.frameOrderCoverageAuthority ||
      (page.frameOrderCoverage && [page.frameOrderCoverage.native, page.frameOrderCoverage.parentPcm]
        .some(v => v.coveredIntervals.length > v.totalCoveredIntervals ||
          v.missingIntervals.length > v.totalMissingIntervals)))
    ctx.addIssue({ code: 'custom', message: '音轨覆盖页计数或完整状态不符' });
});
const pageSchema = audioCoverageStatusPageSchema;
const scopeSchema = z.object({
  ownerId: z.string().min(1), projectId: z.uuid(), sessionId: z.uuid(), runId: z.uuid(),
  goalId: z.uuid(), contractHash: sha, projectSourceVersion: sha,
}).strict();
const statusSchema = z.object({
  id: sha, version: z.literal('audio-coverage-status-v1'),
  scope: scopeSchema, offset: count.max(150), limit: z.number().int().min(1).max(16),
  observedAt: z.iso.datetime(), page: pageSchema,
}).strict().refine(v => v.page.offset === undefined || v.page.offset === v.offset,
  '原音轨状态页与调用offset不符');

/** Records a completed native status observation, not a fidelity verdict.
 * Project and playable-web hashes remain separate source domains. */
export function saveAudioCoverageStatus(
  store: Store, scope: z.infer<typeof scopeSchema>,
  nativePage: ReturnType<typeof audioFidelityCoveragePage>, offset = 0, limit = 16,
) {
  const body = {
    version: 'audio-coverage-status-v1' as const, scope: scopeSchema.parse(scope),
    offset, limit, observedAt: new Date().toISOString(), page: pageSchema.parse(nativePage),
  };
  const saved = statusSchema.parse({ id: hash(body), ...body });
  store.db.exec(`CREATE TRIGGER IF NOT EXISTS immutable_audio_coverage_status_update
    BEFORE UPDATE ON records WHEN OLD.kind='${kind}'
    BEGIN SELECT RAISE(ABORT,'immutable audio coverage status'); END;
    CREATE TRIGGER IF NOT EXISTS immutable_audio_coverage_status_delete
    BEFORE DELETE ON records WHEN OLD.kind='${kind}'
    BEGIN SELECT RAISE(ABORT,'immutable audio coverage status'); END;`);
  const existing = store.get(kind, saved.id, scope.ownerId);
  if (existing && JSON.stringify(existing) !== JSON.stringify(saved))
    throw Error('原音轨覆盖状态记录冲突');
  if (!existing) store.db.prepare(
    'INSERT INTO records(kind,id,owner,data) VALUES(?,?,?,?)',
  ).run(kind, saved.id, scope.ownerId, JSON.stringify(saved));
  return { ...saved.page, statusReceiptRef: saved.id, observedAt: saved.observedAt };
}

/** Historical successful Main invocations only. Native snapshots, tool pages
 * and caller-selected windows must agree; no media read, GET, retry or mutation. */
export function readAudioCoverageHandoff(
  store: Store, scope: { ownerId: string; projectId: string; sessionId: string; runId: string },
  goal: AgentGoal, maxBytes = 6000, secrets: readonly string[] = [],
) {
  const selected = new Set((store.db.prepare(`SELECT DISTINCT refs.value AS id
    FROM records s, json_each(s.data,'$.messages') msg,
    json_each(msg.value,'$.referenceIds') refs
    WHERE s.kind='session' AND s.owner=? AND s.id=? AND json_extract(s.data,'$.projectId')=?
    LIMIT 9`).all(scope.ownerId, scope.sessionId, scope.projectId) as { id: string }[])
    .map((row) => row.id));
  if (!selected.size || selected.size > 8 || !goal.contractHash) return;
  const rows = store.db.prepare(`SELECT data FROM records WHERE kind='tool-detail'
    AND owner=? AND json_extract(data,'$.sessionId')=?
    AND json_extract(data,'$.name')='list_references' ORDER BY rowid DESC LIMIT 64`)
    .all(scope.ownerId, scope.sessionId) as { data: string }[];
  const items: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  let rejectedArchives = 0, omittedForBudget = 0;
  for (const row of rows) {
    const detail = JSON.parse(row.data) as ToolDetail;
    if (detail.isError || detail.state !== 'completed' || detail.ownerId !== scope.ownerId ||
        detail.projectId !== scope.projectId || detail.sessionId !== scope.sessionId) continue;
    try {
      const payload = store.get<{ id: string; text: string }>('tool-payload', detail.id, scope.ownerId);
      if (!payload || payload.id !== detail.id || payload.text.length !== detail.payloadChars ||
          payload.text.length > 64000 || digest(payload.text) !== detail.sha256 ||
          detail.id !== digest(`${scope.projectId}\0${detail.runId}\0${detail.toolCallId}`))
        throw Error('音轨状态归档不符');
      const raw = JSON.parse(payload.text);
      if (raw.arguments?.view !== 'audio_fidelity') continue;
      const referenceId = raw.arguments.referenceId;
      if (!selected.has(referenceId) || seen.has(referenceId)) continue;
      // The latest status remains unknown if it cannot be verified; do not
      // silently replace a damaged newest page with an older success.
      seen.add(referenceId);
      if (raw.isError !== false || raw.result?.details?.failed === true)
        throw Error('音轨状态操作未成功');
      const text = raw.result.content.filter((part: { type: string }) => part.type === 'text')
        .map((part: { text: string }) => part.text).join('\n');
      const { statusReceiptRef, observedAt, ...returned } = JSON.parse(text);
      const saved = statusSchema.parse(store.get(kind, sha.parse(statusReceiptRef), scope.ownerId));
      const { id, ...body } = saved;
      const run = store.get<Run>('run', detail.runId, scope.ownerId);
      if (id !== statusReceiptRef || hash(body) !== id ||
          saved.scope.ownerId !== scope.ownerId || saved.scope.projectId !== scope.projectId ||
          saved.scope.sessionId !== scope.sessionId || saved.scope.runId !== detail.runId ||
          saved.scope.goalId !== goal.id || saved.scope.contractHash !== goal.contractHash ||
          run?.goalId !== goal.id || run.projectId !== scope.projectId ||
          run.sessionId !== scope.sessionId || run.workMode !== 'goal' ||
          saved.page.referenceId !== referenceId || saved.observedAt !== observedAt ||
          saved.offset !== (raw.arguments.offset ?? 0) || saved.limit !== (raw.arguments.limit ?? 16) ||
          JSON.stringify(pageSchema.parse(returned)) !== JSON.stringify(saved.page))
        throw Error('音轨覆盖状态与原调用或目标不符');
      const fact = {
        ...saved.page, reviews: saved.page.reviews.map((review) => ({
          ...review, ...(review.reason ? { reason: safeDiagnosticText(review.reason, 240, secrets) } : {}),
        })),
        statusReceiptRef: id, observedAt, originalRunId: detail.runId, archiveRef: detail.id,
        historicalInvocation: detail.runId !== scope.runId, freshlyAudited: false,
        projectSourceVersion: saved.scope.projectSourceVersion,
        sourceRelation: !goal.runtime?.sourceVersion ? 'current_untracked'
          : goal.runtime.sourceVersion === saved.scope.projectSourceVersion ? 'matches_current' : 'different_source',
        sourceKind: 'playable-web-bytes',
        grantsAcceptance: false,
        interpretation: 'original native audio status; complete reference review coverage does not prove continuous game audio, event order, animation or whole-game acceptance',
      };
      const bytes = Buffer.byteLength(JSON.stringify(fact));
      if (bytes > maxBytes) { omittedForBudget++; continue; }
      maxBytes -= bytes;
      items.push(fact);
    } catch { rejectedArchives++; }
  }
  return items.length || rejectedArchives || omittedForBudget
    ? { version: 'main-audio-coverage-handoff-v1', items, rejectedArchives, omittedForBudget,
      sampledArchives: rows.length, grantsAcceptance: false }
    : undefined;
}
