import { z } from 'zod';
import {
  assetPromptReviewBindingSchema,
  assetPromptReviewPolicySchema,
  assetPromptReviewResultSchema,
  type AssetPromptReviewResult,
} from '../../packages/shared/generation-prompt-review.ts';
import {
  generationPromptReviewEvidence,
  type PromptReviewEvidenceSource,
} from './generation-prompt-review-evidence.ts';

const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const requestId = z.string().regex(/^asset-prompt-review:[a-f0-9]{64}$/u);
const status = z.enum(['queued', 'running', 'completed', 'failed', 'unknown', 'interrupted']);
const blocked = z.object({
  code: z.literal('ASSET_PROMPT_REVIEW_REQUIRED'),
  outcome: z.literal('not_submitted'),
  promptReview: z.object({
    decision: z.enum(['revise', 'uncertain', 'pending', 'unknown', 'unavailable', 'not_started']),
    policyVersion: assetPromptReviewPolicySchema.optional(),
    jobId: z.uuid().optional(),
    jobStatus: status.optional(),
    requestId: requestId.optional(),
    sourceVersion: sha,
    referenceVersion: sha.optional(),
    review: assetPromptReviewResultSchema.optional(),
    noImageGeneration: z.literal(true),
    grantsAcceptance: z.literal(false),
  }),
});
const readback = z.object({
  id: z.uuid(),
  requestId,
  purpose: z.literal('vision'),
  status,
  sourceVersion: sha,
  referenceVersion: sha,
  assetPromptReview: assetPromptReviewBindingSchema,
  result: z.object({ assetPromptReview: assetPromptReviewResultSchema.optional() }).optional(),
});
const clip = (text: string, max: number) =>
  text.length > max ? text.slice(0, max - 1) + '…' : text;

/** Completed actionable native reviews use the existing exact-page pool.
 * Pending/unknown receipts retain their ordinary poll handle; a large
 * provenance object alone cannot acquire a correction-page allowance. */
export function generationPromptReviewPageContext(name: string, raw: unknown, limit: number) {
  let review: AssetPromptReviewResult | undefined;
  if (['generate_image', 'generate_video', 'decompose_reference_image'].includes(name)) {
    const parsed = blocked.safeParse(raw);
    if (!parsed.success) return;
    const r = parsed.data.promptReview;
    if (!r.jobId || !r.requestId || r.jobStatus !== 'completed' ||
        r.decision !== r.review?.decision) return;
    review = r.review;
  } else if (name === 'get_perception_result') {
    const parsed = readback.safeParse(raw);
    if (!parsed.success || parsed.data.status !== 'completed') return;
    review = parsed.data.result?.assetPromptReview;
  } else return;
  if (!review || !['revise', 'uncertain'].includes(review.decision)) return;
  return generationPromptReviewContext(name, raw, limit);
}

/** Preserve the continuation handle before bulky reference/provenance arrays.
 * This is an extractive model-context view, never generation authorization. */
export function generationPromptReviewContext(name: string, raw: unknown, limit: number) {
  let review: AssetPromptReviewResult | undefined;
  let state: {
    decision: string;
    jobId?: string;
    requestId?: string;
    jobStatus?: string;
    policyVersion?: string;
    reviewInputVersion: string;
    referenceVersion?: string;
    generation: 'not_submitted' | 'review_only';
  };
  if (['generate_image', 'generate_video', 'decompose_reference_image'].includes(name)) {
    const parsed = blocked.safeParse(raw);
    if (!parsed.success) return;
    const r = parsed.data.promptReview;
    state = {
      generation: 'not_submitted',
      decision: r.decision,
      jobId: r.jobId,
      requestId: r.requestId,
      jobStatus: r.jobStatus,
      policyVersion: r.policyVersion,
      reviewInputVersion: r.sourceVersion,
      referenceVersion: r.referenceVersion,
    };
    review = r.review;
  } else if (name === 'get_perception_result') {
    const parsed = readback.safeParse(raw);
    if (!parsed.success) return;
    const r = parsed.data;
    review = r.status === 'completed' ? r.result?.assetPromptReview : undefined;
    state = {
      generation: 'review_only',
      decision:
        review?.decision ?? (['queued', 'running'].includes(r.status) ? 'pending' : 'unknown'),
      jobId: r.id,
      requestId: r.requestId,
      jobStatus: r.status,
      policyVersion: r.assetPromptReview.version,
      reviewInputVersion: r.sourceVersion,
      referenceVersion: r.referenceVersion,
    };
  } else return;

  const deviations = review?.deviations ?? [];
  const candidateChecks = review?.candidateChecks ?? [];
  const uncertainties = review?.uncertainties ?? [];
  const shown: Record<string, unknown>[] = [];
  const shownCandidates: Record<string, unknown>[] = [];
  const unknowns: string[] = [];
  const evidenceSources = generationPromptReviewEvidence(name, raw);
  const shownSources: PromptReviewEvidenceSource[] = [];
  const footer =
    '仅提示词/锚图审查，不代表已生成素材或游戏验收。jobId是感知评审ID，用get_perception_result查询，不是get_media_job。pending/unknown只核对原评审，不重提未知请求；revise按偏差修改候选后仍由服务校核。完整证据见工具详情。';
  const format = () =>
    JSON.stringify({
      source: 'asset-prompt-review',
      ...state,
      gameSourceRelation: 'not_applicable',
      ...(state.jobId
        ? { read: { tool: 'get_perception_result', parameters: { jobId: state.jobId } } }
        : {}),
      deviations: shown,
      omittedDeviations: deviations.length - shown.length,
      ...(candidateChecks.length ? {
        candidateChecks: shownCandidates,
        omittedCandidateChecks: candidateChecks.length - shownCandidates.length,
      } : {}),
      uncertainties: unknowns,
      omittedUncertainties: uncertainties.length - unknowns.length,
      ...(evidenceSources.length ? {
        evidenceSources: shownSources,
        omittedEvidenceSources: evidenceSources.length - shownSources.length,
      } : {}),
      grantsAcceptance: false,
    }) +
    '\n' +
    footer;
  if (format().length > limit) return;
  for (const row of [...candidateChecks].sort((a, b) => Number(!!b.requested) - Number(!!a.requested))) {
    shownCandidates.push({
      aspect: clip(row.aspect, 60),
      observed: clip(row.observed, 100),
      ...(row.requested && row.reason ? { requested: clip(row.requested, 100), reason: clip(row.reason, 100) } : {}),
      evidenceIds: row.evidenceIds.slice(0, 2),
    });
    if (format().length > limit) {
      shownCandidates.pop();
      break;
    }
  }
  for (const row of deviations) {
    shown.push({
      aspect: clip(row.aspect, 60),
      observed: clip(row.observed, 100),
      requested: clip(row.requested, 100),
      reason: clip(row.reason, 100),
      evidenceIds: row.evidenceIds.slice(0, 2),
    });
    if (format().length > limit) {
      shown.pop();
      break;
    }
  }
  for (const text of uncertainties) {
    unknowns.push(clip(text, 100));
    if (format().length > limit) {
      unknowns.pop();
      break;
    }
  }
  for (const source of evidenceSources) {
    shownSources.push(source);
    if (format().length > limit) {
      shownSources.pop();
      continue;
    }
  }
  return format();
}
