import { z } from 'zod';
import {
  isCandidateGenerationAnchor,
  isOriginalGenerationAnchor,
} from '../../packages/shared/generation-prompt-review.ts';

const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const frameId = z.string().regex(/^[\w-]{1,80}$/u);
const seconds = z.number().min(0).max(86400);
const evidenceId = z.string().refine((id) =>
  /^reference-[\w-]{1,70}$/u.test(id) || isCandidateGenerationAnchor(id));
const crop = z.object({
  x: z.number().int().nonnegative(),
  y: z.number().int().nonnegative(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
});
const refs = z.array(z.object({
  referenceId: z.uuid(),
  selected: z.array(z.object({
    evidenceId, frameId, seconds,
    lineage: z.object({
      referenceAssetId: z.uuid(),
      windowIntentId: sha.optional(),
      nativeCrop: crop.optional(),
    }).optional(),
  })).max(5),
})).max(16);
const anchor = z.object({
  assetId: z.uuid(),
  transport: z.object({ original: z.object({ sha256: sha }) }),
  canonical: z.unknown().optional(),
});
const canonical = z.object({
  evidenceId: z.string().refine(isOriginalGenerationAnchor),
  grantId: z.uuid(),
  manifest: z.object({
    version: z.enum(['reference-frame-png-v1', 'reference-frame-png-v2', 'reference-frame-png-v3']),
    referenceId: z.uuid(),
    frameId, seconds,
    outputSha256: sha,
    crop: crop.nullable(),
    window: z.object({ intentId: sha }).optional(),
  }),
});
const proof = z.object({
  anchor: z.unknown().optional(),
  tailAnchor: z.unknown().optional(),
  additionalAnchors: z.array(z.unknown()).max(3).optional(),
});
const manifest = z.array(z.object({
  id: evidenceId,
  kind: z.literal('image'),
  seconds,
  sha256: sha,
  bytes: z.number().int().positive(),
})).max(5);

export interface PromptReviewEvidenceSource {
  evidenceId: string;
  inputRole: 'generation-input' | 'review-support';
  origin: 'original-reference' | 'candidate';
  seconds?: number;
  referenceId?: string;
  frameId?: string;
  assetId?: string;
  crop?: z.infer<typeof crop>;
  windowIntentId?: string;
}
const unique = (items: { evidenceId: string }[]) =>
  new Set(items.map(item => item.evidenceId)).size === items.length;

/** Called only after the caller validates a native prompt-review envelope.
 * This copies bounded host metadata, not review prose or new export grants.
 * Candidate anchors' manifest time zero is not an original-footage timestamp. */
export function generationPromptReviewEvidence(
  name: string,
  raw: unknown,
): PromptReviewEvidenceSource[] {
  if (name === 'get_perception_result') {
    const input = z.object({ inputManifest: manifest }).safeParse(raw);
    if (!input.success) return [];
    const sources = input.data.inputManifest.map((item): PromptReviewEvidenceSource => ({
      evidenceId: item.id,
      inputRole: isOriginalGenerationAnchor(item.id) || isCandidateGenerationAnchor(item.id)
        ? 'generation-input' : 'review-support',
      origin: isCandidateGenerationAnchor(item.id) ? 'candidate' : 'original-reference',
      ...(!isCandidateGenerationAnchor(item.id) ? { seconds: item.seconds } : {}),
    }));
    return unique(sources)
      ? [...sources.filter(s => s.inputRole === 'generation-input'),
          ...sources.filter(s => s.inputRole === 'review-support')]
      : [];
  }
  const input = z.object({
    promptReview: z.object({ refs: z.unknown().optional(), proof: z.unknown().optional() }),
  }).safeParse(raw);
  if (!input.success) return [];
  const result: PromptReviewEvidenceSource[] = [];
  const anchors = proof.safeParse(input.data.promptReview.proof);
  if (anchors.success) {
    const entries = [
      { raw: anchors.data.anchor, label: 'anchor' },
      { raw: anchors.data.tailAnchor, label: 'tail-anchor' },
      ...(anchors.data.additionalAnchors ?? []).map((raw, i) => ({ raw, label: `extra-anchor-${i + 1}` })),
    ];
    for (const item of entries) {
      const parsed = anchor.safeParse(item.raw);
      if (!parsed.success) continue;
      const a = parsed.data;
      if (a.canonical !== undefined) {
        const original = canonical.safeParse(a.canonical);
        if (!original.success || original.data.grantId !== a.assetId ||
            original.data.evidenceId !== `reference-${item.label}` ||
            original.data.manifest.outputSha256 !== a.transport.original.sha256) continue;
        const c = original.data;
        result.push({
          evidenceId: c.evidenceId, inputRole: 'generation-input', origin: 'original-reference',
          assetId: a.assetId, referenceId: c.manifest.referenceId,
          frameId: c.manifest.frameId, seconds: c.manifest.seconds,
          ...(c.manifest.crop ? { crop: c.manifest.crop } : {}),
          ...(c.manifest.window ? { windowIntentId: c.manifest.window.intentId } : {}),
        });
      } else {
        result.push({
          evidenceId: `input-${item.label}`, inputRole: 'generation-input',
          origin: 'candidate', assetId: a.assetId,
        });
      }
    }
  }
  const references = refs.safeParse(input.data.promptReview.refs);
  if (references.success) {
    const sources = references.data.flatMap(ref => ref.selected.map((frame): PromptReviewEvidenceSource => ({
      evidenceId: frame.evidenceId, inputRole: 'review-support', origin: 'original-reference',
      referenceId: ref.referenceId, frameId: frame.frameId, seconds: frame.seconds,
      ...(frame.lineage ? { assetId: frame.lineage.referenceAssetId } : {}),
      ...(frame.lineage?.nativeCrop ? { crop: frame.lineage.nativeCrop } : {}),
      ...(frame.lineage?.windowIntentId ? { windowIntentId: frame.lineage.windowIntentId } : {}),
    })));
    if (unique(sources) && sources.every(s =>
      s.evidenceId.startsWith('reference-') && !isOriginalGenerationAnchor(s.evidenceId)))
      result.push(...sources);
  }
  return unique(result) ? result : [];
}
