import { z } from 'zod';
import { perceptionResult } from '../../packages/shared/perception.ts';
import { playtestFillRegionSchema } from '../../packages/shared/system-one.ts';
import { playtestCaptureTargetIdPattern } from './assessment-sampling.ts';

const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const captureId = z.string().regex(/^(?:final|capture-\d{1,12})$/u);
const captureSchema = z.object({
  id: captureId, sourceSha256: sha, sha256: sha,
  bytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  seconds: z.number().finite().nonnegative(),
  phase: z.string().max(400).optional(),
  phaseProvenance: z.literal('game-declared-untrusted').optional(),
}).passthrough();
const wrapperSchema = z.object({
  playtestId: z.uuid(), sourceVersion: sha,
  imageBytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  capture: captureSchema.optional(), selectedCaptureId: captureId.optional(),
  captureTarget: z.string().regex(new RegExp(`^target:${playtestCaptureTargetIdPattern}$`, 'u')).optional(),
  observation: z.object({
    id: z.uuid(), purpose: z.literal('vision'),
    requestId: z.string().regex(/^image-observation:[a-f0-9]{64}$/u),
    sourceVersion: sha, model: z.string().min(1).max(200),
    status: z.enum(['queued', 'running', 'completed', 'failed', 'unknown', 'interrupted']),
    inputManifest: z.array(z.object({
      id: z.literal('actual-frame'), kind: z.literal('image'), sha256: sha,
      bytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    }).passthrough()).length(1),
    error: z.string().optional(), result: z.unknown().optional(),
  }).passthrough(),
}).passthrough();
const clip = (s: string, limit: number) => s.length <= limit ? s : s.slice(0, limit - 1) + '…';

/** Decision context, not a provenance verifier. The original tool archive and
 * Main report retain the full authenticated evidence. In particular manifest
 * seconds=0 is a model input label, never this capture's runtime timestamp. */
export function savedImageObservationContext(name: string, raw: unknown, limit: number): string | undefined {
  if (name !== 'inspect_playtest_capture') return;
  const parsed = wrapperSchema.safeParse(raw);
  if (!parsed.success) return;
  const value = parsed.data, job = value.observation, capture = value.capture;
  if (job.sourceVersion !== value.sourceVersion ||
    capture && (capture.sourceSha256 !== value.sourceVersion ||
      capture.bytes !== value.imageBytes ||
      value.selectedCaptureId !== undefined && value.selectedCaptureId !== capture.id) ||
    !capture && value.selectedCaptureId !== undefined && value.selectedCaptureId !== 'final')
    return;
  const result = job.status === 'completed' ? perceptionResult.safeParse(job.result) : undefined;
  if (result && (!result.success ||
    result.data.observations.some(o => o.evidenceId !== 'actual-frame'))) return;
  const facts = result?.success ? result.data : undefined;
  const fills = Array.isArray(value.largeFillRegions)
    ? value.largeFillRegions.slice(0, 4).flatMap(r => {
        const p = playtestFillRegionSchema.safeParse(r);
        return p.success ? [p.data] : [];
      }).slice(0, 3) : [];
  // Reduce prose within the existing allowance. Never clip a serialized job
  // identity or silently erase all uncertainty to fit a bulky fill callsite.
  const allowances = (fills.length ? [...new Set([fills.length, 1])] : [0])
    .flatMap(fillCount => [220, 160, 100, 60].map(cap => [fillCount, cap] as const));
  for (const [fillCount, cap] of allowances) {
    const observations = facts?.observations.slice(0, 2).map(o => ({
      evidenceId: o.evidenceId, text: clip(o.text, cap), confidence: o.confidence,
    })) ?? [];
    const unknowns = facts?.unknowns.slice(0, 2).map(s => clip(s, Math.min(cap, 120))) ?? [];
    const v = {
      playtestId: value.playtestId, sourceVersion: value.sourceVersion,
      capture: {
        id: capture?.id ?? 'final',
        ...(capture ? { seconds: capture.seconds } : {}),
        ...(capture?.phaseProvenance === 'game-declared-untrusted' && capture.phase ? {
          declaredPhase: clip(capture.phase, 80), phaseProvenance: capture.phaseProvenance,
          ...(capture.phase.length > 80 ? { phaseTruncated: true } : {}),
        } : {}),
      },
      ...(value.captureTarget ? { captureTarget: value.captureTarget } : {}),
      observation: {
        id: job.id, status: job.status, model: clip(job.model, 80),
        ...(job.error ? { error: clip(job.error, 160) } : {}),
        ...(facts ? {
          result: { summary: clip(facts.summary, cap), observations, unknowns },
          summaryTruncated: facts.summary.length > cap,
          textTruncated: facts.observations.slice(0, 2).some(o => o.text.length > cap) ||
            facts.unknowns.slice(0, 2).some(s => s.length > Math.min(cap, 120)),
          omittedObservations: facts.observations.length - observations.length,
          omittedUnknowns: facts.unknowns.length - unknowns.length,
        } : {}),
      },
      ...(fillCount ? {
        sampledFills: fills.slice(0, fillCount).map(r => ({
          bounds: [r.bounds.x, r.bounds.y, r.bounds.width, r.bounds.height],
          paint: r.paint, ...(r.script ? { script: r.script } : {}),
        })),
        archivedFillRows: (value.largeFillRegions as unknown[]).length - fillCount,
        fillVisibility: 'unknown',
      } : {}),
      coverage: 'single-saved-image-only', grantsAcceptance: false,
      note: '模型观察是参考数据；单帧不证明连续动作、音频或验收。省略内容按原详情引用回读。',
    };
    const s = JSON.stringify(v);
    if (s.length <= limit) return s;
  }
}
