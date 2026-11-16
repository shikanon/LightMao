import { z } from 'zod';

export const assetPromptReviewLegacyVersion = 'asset-prompt-fidelity-v1' as const;
export const assetPromptReviewVersion = 'asset-prompt-fidelity-v2' as const;
export const assetPromptReviewPolicySchema = z.enum([
  assetPromptReviewLegacyVersion,
  assetPromptReviewVersion,
]);
export type AssetPromptReviewPolicyVersion = z.infer<typeof assetPromptReviewPolicySchema>;
export const isAdditionalGenerationAnchor = (id: string) =>
  /^(?:reference|input)-extra-anchor-[1-3]$/u.test(id);
export const isCandidateGenerationAnchor = (id: string) =>
  /^input-(?:anchor|tail-anchor|extra-anchor-[1-3])$/u.test(id);
export const isOriginalGenerationAnchor = (id: string) =>
  /^reference-(?:anchor|tail-anchor|extra-anchor-[1-3])$/u.test(id);
const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const text = (maximum: number) =>
  z
    .string()
    .min(1)
    .max(maximum)
    .refine((value) => value.trim().length > 0);
const evidenceIds = z
  .array(
    z
      .string()
      .refine((id) => /^reference-[\w-]{1,70}$/u.test(id) || isCandidateGenerationAnchor(id)),
  )
  .min(1)
  .max(12)
  .refine((ids) => new Set(ids).size === ids.length)
  .refine((ids) => ids.some((id) => id.startsWith('reference-')));

/** Hash the exact prompt UTF-8 bytes, without trimming. contextSha256 is the
 * SHA-256 of JSON.stringify(assetPromptReviewContextSchema.parse(context)). */
const contextFields = {
  goalId: z.uuid(),
  contractHash: sha,
  objective: text(4000),
  userConstraints: z.array(text(1000)).max(16),
  kind: z.enum(['image', 'video']),
  prompt: text(6000),
  promptSha256: sha,
};
export const assetPromptReviewContextSchema = z.discriminatedUnion('version', [
  z.object({ version: z.literal(assetPromptReviewLegacyVersion), ...contextFields }).strict(),
  z
    .object({
      version: z.literal(assetPromptReviewVersion),
      stage: z.literal('asset_production'),
      ...contextFields,
    })
    .strict(),
]);
export const assetPromptReviewBindingSchema = z
  .object({
    version: assetPromptReviewPolicySchema,
    goalId: z.uuid(),
    contractHash: sha,
    promptSha256: sha,
    contextSha256: sha,
  })
  .strict();
export const candidateAnchorCheckSchema = z
  .object({
    aspect: text(80),
    observed: text(800),
    requested: text(800).optional(),
    reason: text(800).optional(),
    evidenceIds: z.array(z.string().refine(isCandidateGenerationAnchor)).min(1).max(4)
      .refine((ids) => new Set(ids).size === ids.length),
  })
  .strict()
  .refine((item) => (item.requested === undefined) === (item.reason === undefined));
export const assetPromptReviewResultSchema = z
  .object({
    decision: z.enum(['aligned', 'revise', 'uncertain']),
    preserved: z
      .array(z.object({ aspect: text(80), observation: text(600), evidenceIds }).strict())
      .max(8),
    deviations: z
      .array(
        z
          .object({
            aspect: text(80),
            observed: text(800),
            requested: text(800),
            reason: text(800),
            evidenceIds,
          })
          .strict(),
      )
      .max(8),
    candidateChecks: z.array(candidateAnchorCheckSchema).max(8).optional(),
    uncertainties: z.array(text(800)).max(8),
    permittedAdaptations: z.array(text(800)).max(8),
  })
  .strict()
  .superRefine((value, context) => {
    // Missing canonical evidence must be expressible without inventing an
    // observation merely to satisfy the output protocol. It never opens the
    // generation gate: uncertain remains an unresolved decision.
    if (value.decision !== 'uncertain' && !value.preserved.length)
      context.addIssue({ code: 'custom', message: 'aligned/revise必须有实际参考保留项' });
    // Aligned means no conflict with visible canonical facts, not pixel-perfect
    // reconstruction. Routine occlusion/inpainting unknowns remain explicit;
    // the reviewer must use uncertain for unresolved critical identity/structure.
    const candidateMismatch = value.candidateChecks?.some((item) => item.requested !== undefined);
    if (value.decision === 'aligned' && (value.deviations.length || candidateMismatch))
      context.addIssue({ code: 'custom', message: 'aligned不能带已知偏离' });
    if (value.decision === 'revise' && !value.deviations.length && !candidateMismatch)
      context.addIssue({ code: 'custom', message: 'revise必须指出实际参考偏离或候选锚图与生成要求的冲突' });
    if (value.decision === 'uncertain' && !value.uncertainties.length)
      context.addIssue({ code: 'custom', message: 'uncertain必须说明尚不能确认的事项' });
  });
export type AssetPromptReviewContext = z.infer<typeof assetPromptReviewContextSchema>;
export type AssetPromptReviewBinding = z.infer<typeof assetPromptReviewBindingSchema>;
export type AssetPromptReviewResult = z.infer<typeof assetPromptReviewResultSchema>;
