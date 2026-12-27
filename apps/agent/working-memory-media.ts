import { createHash } from 'node:crypto';
import { z } from 'zod';
import { perceptionResult } from '../../packages/shared/perception.ts';
import { readArchivedDirectImage } from './direct-image-read.ts';
import type { Observation, ObservationInput } from './working-memory-types.ts';

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const count = z.number().int().nonnegative().safe();
const attachmentPage = z.object({
  kind: z.literal('text'),
  status: z.literal('completed'),
  asset: z.object({ id: z.uuid(), sha256: sha }),
  sourceSha256: sha,
  offset: count,
  totalChars: count,
  limit: count.min(1).max(8000),
  nextOffset: count.optional(),
  text: z.string().max(8000),
});
const completedJob = z.object({
  id: z.uuid(),
  status: z.literal('completed'),
  purpose: z.enum(['vision', 'audio', 'score']),
  inputSha256: sha,
  outputSha256: sha,
  result: perceptionResult,
});
const reviews = z.object({
  reviews: z
    .array(
      z.object({
        reviewId: sha,
        decision: z.enum(['baseline', 'candidate', 'revise', 'uncertain', 'pass']),
        summary: z.string(),
      }),
    )
    .min(1),
  pending: z.undefined().optional(),
  lookup: z.undefined().optional(),
});
const pixelGrid = z.object({
  inspected: z.literal(true),
  source: z.object({
    path: z.string().optional(),
    assetId: z.uuid().optional(),
    sha256: sha,
    byteVerification: z.literal('sha256-and-size'),
    binding: z.object({
      kind: z.string(),
      jobId: z.uuid().optional(),
      layerZIndex: count.optional(),
    }),
  }),
  qa: z.looseObject({ visibilityPassed: z.literal(true) }),
});

function pixels({ name, args, result }: ObservationInput): Observation | undefined {
  // Use the same call binding, receipt, JPEG dimensions and byte hash checks
  // as native image replay. An evicted image or text summary isn't a pixel read.
  if (
    result.content.length !== 2 ||
    result.content[0].type !== 'text' ||
    result.content[1].type !== 'image'
  )
    return;
  const direct = readArchivedDirectImage(
    name,
    args,
    result as Parameters<typeof readArchivedDirectImage>[2],
  );
  if (!direct) return;
  const { source, sample } = direct.receipt;
  const target =
    source.kind === 'attachment'
      ? [source.assetId]
      : source.kind === 'playtest'
        ? [source.playtestId, source.captureId]
        : source.kind === 'reference-frame'
          ? [source.referenceId, source.frameId, source.window?.intentId]
          : source.kind === 'video-material'
            ? [source.sourceId, source.argumentsSha256]
            : [source.artifactId, source.frameId];
  return {
    kind: 'image',
    key: digest([source.kind, ...target]),
    version: digest(direct.receipt),
    label: `像素样本${sample.width}x${sample.height}`,
  };
}

/** Only local reads and completed, already persisted perception results.
 * Submissions, capture, revalidation and reconciliation may have side effects.
 * No prompt, filename, review prose, action or raw media leaves the adapter. */
export function mediaObservation(input: ObservationInput): Observation | undefined {
  const { name, args, result } = input;
  const details = result.details as Record<string, unknown> | undefined;
  if (details?.failed || (details?.outcome && details.outcome !== 'completed')) return;
  if (
    name === 'inspect_video_material' ||
    name === 'inspect_visual_frame' ||
    name === 'inspect_reference_frame' ||
    (name === 'inspect_playtest_capture' && args.captureKind === 'pixels') ||
    (name === 'analyze_attachment' && args.view === 'pixels')
  )
    return pixels(input);

  if (
    ![
      'analyze_attachment',
      'get_perception_result',
      'read_visual_reviews',
      'inspect_game_asset_pixels',
    ].includes(name)
  )
    return;
  const [part] = result.content;
  if (result.content.length !== 1 || part.type !== 'text' || !part.text) return;
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(part.text);
  } catch {
    return;
  }
  if (!body || typeof body !== 'object' || body.error || body.failed) return;
  if (name === 'analyze_attachment' && !details?.savedJobId) {
    if (args.view !== undefined || details?.attachment !== true) return;
    const parsed = attachmentPage.safeParse(body);
    if (!parsed.success) return;
    const { asset, sourceSha256, offset, totalChars, limit, nextOffset, text } = parsed.data;
    const end = offset + text.length;
    const expected = Math.min(offset + limit, totalChars);
    if (
      asset.id !== args.assetId ||
      asset.sha256 !== sourceSha256 ||
      offset !== (args.offset ?? 0) ||
      limit !== (args.limit ?? 4000) ||
      (totalChars > 0 && !text.length) ||
      (end !== expected && !(expected < totalChars && end === expected - 1)) ||
      nextOffset !== (end < totalChars ? end : undefined) ||
      /[\uD800-\uDFFF]/u.test(text)
    )
      return;
    return {
      kind: 'data',
      label: '附件原文',
      key: digest(['text', asset.id]),
      version: sourceSha256,
      range: [offset, end, totalChars],
    };
  }
  if (name === 'get_perception_result' || name === 'analyze_attachment') {
    if (args.revalidate || args.recentAttachmentReviews) return;
    if (
      name === 'analyze_attachment' &&
      (args.view !== undefined ||
        details?.attachment !== true ||
        !z.uuid().safeParse(args.assetId).success ||
        args.assetId !== details.assetId)
    )
      return;
    const job = completedJob.safeParse(body);
    if (
      !job.success ||
      job.data.id !== (name === 'analyze_attachment' ? details?.savedJobId : args.jobId)
    )
      return;
    return {
      kind: job.data.purpose === 'audio' ? 'data' : 'image',
      key: digest(['perception', job.data.id]),
      version: digest(job.data),
      label: { audio: '音频观察', vision: '视觉观察', score: '视觉评分' }[job.data.purpose],
    };
  }
  if (name === 'read_visual_reviews') {
    if (args.lookupPending) return;
    const page = reviews.safeParse(body);
    if (
      !page.success ||
      (args.reviewId !== undefined &&
        (page.data.reviews.length !== 1 || page.data.reviews[0].reviewId !== args.reviewId))
    )
      return;
    return {
      kind: 'image',
      key: digest(['reviews', args.reviewId]),
      version: digest(body),
      label: '历史评审',
      maxAgeMs: 30000,
    };
  }
  const grid = pixelGrid.safeParse(body);
  if (!grid.success || details?.visibilityPassed !== true) return;
  const { source } = grid.data;
  if (
    source.sha256 !== details.sourceSha256 ||
    [args.path, args.jobId, args.assetId].filter((v) => v !== undefined).length !== 1
  )
    return;
  if (args.path !== undefined) {
    if (source.path !== args.path || source.binding.kind !== 'sandbox-project-snapshot') return;
  } else {
    if (!source.assetId || source.assetId !== details.assetId) return;
    if (args.jobId !== undefined) {
      if (
        source.binding.kind !== 'completed-session-generation' ||
        source.binding.jobId !== args.jobId ||
        source.binding.layerZIndex !== args.layerZIndex
      )
        return;
    } else if (source.assetId !== args.assetId) return;
  }
  return {
    kind: 'image',
    key: digest([
      'grid',
      Object.keys(args)
        .sort()
        .map((k) => [k, args[k]]),
    ]),
    version: digest([source, grid.data.qa]),
    label: '像素检查',
  };
}
