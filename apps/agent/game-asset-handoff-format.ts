import { z } from 'zod';

export const GAME_ASSET_HANDOFF_INVALID = 'GAME_ASSET_HANDOFF_INVALID';
export const gameMediaHandoffVersion = 'game-media-handoff-v1';

export interface GameAssetHandoffIssue {
  path: string;
  code: 'invalid_json' | 'expected_object';
  line?: number;
  column?: number;
}

/** The game collaboration convention reserves this manifest, including per-pack manifests.
 * Ordinary project JSON and JSONC files keep their existing editor behavior. */
export function isGameAssetHandoffManifest(path: string) {
  if (path.startsWith('/') || /[\\\u0000]/u.test(path)) return false;
  const parts = path.split('/').filter((part) => part && part !== '.');
  return (
    !parts.some((part) => part === '..') &&
    /^handoffs\/assets\/(?:[^/]+\/)*manifest\.json$/iu.test(parts.join('/'))
  );
}

export function gameAssetHandoffIssue(
  path: string,
  content: string,
): GameAssetHandoffIssue | undefined {
  if (!isGameAssetHandoffManifest(path)) return;
  try {
    const value: unknown = JSON.parse(content);
    if (!value || typeof value !== 'object' || Array.isArray(value))
      return { path, code: 'expected_object' };
  } catch (error) {
    // V8's message may contain private file excerpts. Retain only coordinates.
    const match =
      error instanceof SyntaxError && /\(line (\d+) column (\d+)\)$/u.exec(error.message);
    return {
      path,
      code: 'invalid_json',
      ...(match ? { line: Number(match[1]), column: Number(match[2]) } : {}),
    };
  }
}

export function assertGameAssetHandoffFormat(path: string, content: string) {
  const issue = gameAssetHandoffIssue(path, content);
  if (!issue) return;
  const problem =
    issue.code === 'expected_object'
      ? '须为 JSON 对象'
      : issue.line
        ? `在第 ${issue.line} 行第 ${issue.column} 列无法解析`
        : '含有无效或不完整的 JSON';
  throw Object.assign(
    Error(`素材交接清单 ${path} ${problem}。请修复清单后提交，原素材任务回执保留。`),
    { code: GAME_ASSET_HANDOFF_INVALID, statusCode: 422 },
  );
}

const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const dimension = z.number().int().min(1).max(8192);
const coordinate = z.number().finite().min(0).max(8192);
const extent = coordinate.positive();
const frameId = z.string().regex(/^[\w-]{1,48}$/u);
const gridInset = z.number().int().min(0).max(128);
export const gameAssetHandoffGrid = z
  .object({
    columns: z.number().int().min(1).max(16),
    rows: z.number().int().min(1).max(16),
    count: z.number().int().min(1).max(128),
    margin: gridInset.optional(),
    spacing: gridInset.optional(),
    sourceCrop: z
      .object({
        x: coordinate.int(),
        y: coordinate.int(),
        width: dimension,
        height: dimension,
      })
      .optional(),
  })
  .refine(({ columns, rows, count }) => count <= columns * rows);
const candidateIdentity = z.object({
  name: z.string().trim().min(1).max(180),
  backend: z.object({
    jobId: z.uuid(),
    assetId: z.uuid(),
    sha256: sha,
  }),
  source: z.object({
    referenceAssetId: z.uuid(),
    referenceSha256: sha,
  }),
});
const reviewedAsset = candidateIdentity.extend({
  backend: candidateIdentity.shape.backend.extend({
    layerZIndex: z.number().int().min(0).max(16).optional(),
  }),
  source: candidateIdentity.shape.source.extend({ frameId }),
  layout: z.object({ animation: z.boolean() }).passthrough(),
  placement: z
    .object({
      baseSize: z.tuple([dimension, dimension]),
      drawRect: z.tuple([coordinate, coordinate, extent, extent]),
    })
    .optional(),
  qa: z.object({
    pixelVisibility: z.object({ technicalPassed: z.literal(true) }),
    referenceComparison: z.object({ status: z.literal('completed'), jobId: z.uuid() }),
  }),
});
const generatedVideo = candidateIdentity.extend({
  mediaKind: z.literal('video'),
  source: candidateIdentity.shape.source.extend({
    frameId: frameId.optional(),
    lastFrame: z.object({ assetId: z.uuid(), sha256: sha }).optional(),
  }),
  layout: z.object({ animation: z.literal(true) }),
  qa: z.object({ motion: z.literal('pending'), alpha: z.literal('pending') }).strict(),
});
const orderedImageLayout = gameAssetHandoffGrid.safeExtend({
  animation: z.boolean(),
  names: z.array(z.string().regex(/^[A-Za-z0-9_-]{1,60}$/u)).min(1).max(128),
}).refine(({ count, names }) => names.length === count && new Set(names).size === names.length);
const layoutNameLimit = 8;
export type GameAssetHandoffReportedLayout = {
  usage: 'tiles' | 'animation';
  grid: z.infer<typeof gameAssetHandoffGrid>;
  names: string[];
  omittedNames: number;
};
/** Layout semantics remain reported data, including for legacy handwritten
 * manifests. Validate the entire list before projecting its original prefix.
 * Main must inspect the same image bytes; omitted names are never inferred. */
function reportedImageLayout(layout: unknown): GameAssetHandoffReportedLayout | undefined {
  const parsed = orderedImageLayout.safeParse(layout);
  if (!parsed.success) return;
  const { animation, names, ...grid } = parsed.data;
  return {
    usage: animation ? 'animation' : 'tiles',
    grid,
    names: names.slice(0, layoutNameLimit),
    omittedNames: Math.max(0, names.length - layoutNameLimit),
  };
}
type HandoffCandidate = z.infer<typeof reviewedAsset.shape.backend> & {
  name: string;
  referenceAssetId: string;
  referenceSha256: string;
  frameId?: string;
  lastFrame?: z.infer<typeof generatedVideo.shape.source>['lastFrame'];
  animation: boolean;
  mediaKind?: 'video';
  placement?: z.infer<typeof reviewedAsset.shape.placement>;
  reportedGrid?: z.infer<typeof gameAssetHandoffGrid>;
  reportedLayout?: GameAssetHandoffReportedLayout;
  reportedReviewJobId?: string;
};
const displayName = (name: string) => name.replace(/[\u0000-\u001f\u007f]/gu, ' ').slice(0, 80);

/** Project only references and bounded geometry from the sealed file. These
 * are the child's reported values until the backend receipt is matched. */
export function gameAssetHandoffCandidates(content: string): HandoffCandidate[] {
  const manifest = z
    .object({
      version: z.unknown().optional(),
      grantsAcceptance: z.unknown().optional(),
      assets: z.array(z.unknown()).max(64),
    })
    .safeParse(JSON.parse(content));
  if (!manifest.success) return [];
  return manifest.data.assets.flatMap<HandoffCandidate>((value) => {
    const video =
      manifest.data.version === gameMediaHandoffVersion &&
      manifest.data.grantsAcceptance === false &&
      generatedVideo.safeParse(value);
    if (video && video.success) {
      const { name, backend, source } = video.data;
      return [
        { name: displayName(name), ...backend, ...source, animation: true, mediaKind: 'video' },
      ];
    }
    const parsed = reviewedAsset.safeParse(value);
    if (!parsed.success) return [];
    const { name, backend, source, layout, placement, qa } = parsed.data;
    const grid = layout.animation ? gameAssetHandoffGrid.safeParse(layout) : undefined;
    const reportedLayout = reportedImageLayout(layout);
    return [
      {
        name: displayName(name),
        ...backend,
        ...source,
        animation: layout.animation,
        ...(grid?.success ? { reportedGrid: grid.data } : {}),
        ...(reportedLayout ? { reportedLayout } : {}),
        ...(placement ? { placement } : {}),
        reportedReviewJobId: qa.referenceComparison.jobId,
      },
    ];
  });
}

export interface GameAssetHandoffIndex {
  path: string;
  sha256: string;
  candidates: ReturnType<typeof gameAssetHandoffCandidates>;
  omitted: number;
}
