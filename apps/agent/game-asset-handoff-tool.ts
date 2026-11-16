import { createHash } from 'node:crypto';
import { Type } from 'typebox';
import { z } from 'zod';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import type { GenerationJob } from '../../packages/shared/types.ts';
import type { ConversationAttachmentService } from './conversation-attachments.ts';
import {
  gameAssetHandoffCandidates,
  gameAssetHandoffGrid,
  gameMediaHandoffVersion,
} from './game-asset-handoff-format.ts';
import { nativeLayerPlacement } from './generation-layer-layout.ts';
import type { IsolatedExecutor } from './isolation.ts';
import type { readNativeReferenceCrop } from './reference-frame-tools.ts';
import type { ToolContextArchive } from './tool-context.ts';
import { projectAssetImportMaxBytes } from './sandbox.ts';

export const gameAssetHandoffToolName = 'write_game_asset_handoff';
export const gameAssetHandoffPrerequisites = {
  image: ['write_file', 'inspect_game_asset_pixels', 'get_perception_result'],
  video: ['write_file', 'get_media_job', 'generate_video'],
} as const;

/** Delegated deliverable intent controls yielding only. Reference videos in a
 * whole-game objective do not turn an ordinary PNG handoff into an interim one. */
export function requiresVideoAssetDelivery(responsibility: string, acceptance: string, delivery = '') {
  return (
    /(?:视频|\bvideo)\s*job\s*id\b/iu.test(acceptance) ||
    /\bgenerate_video\s*[:：(]/u.test(delivery) ||
    /(?:生成|制作|产出|交付)[^。；\n]{0,80}(?:短视频候选|动作视频|大招视频|演出视频|过场视频)/u.test(
      responsibility,
    )
  );
}
const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const packPattern = '^[a-z0-9][a-z0-9_-]{0,59}$';
const packRootPattern = /^handoffs\/assets\/(?:[a-z0-9][a-z0-9_-]{0,59}\/)*$/u;
const input = z
  .object({
    pack: z.string().regex(new RegExp(packPattern)),
    entries: z
      .array(
        z.union([
          z.object({ inspectionRef: sha, reviewJobId: z.uuid() }).strict(),
          z.object({ imageJobId: z.uuid(), reviewJobId: z.uuid() }).strict(),
          z.object({ reviewJobId: z.uuid() }).strict(),
          z.object({ videoJobId: z.uuid() }).strict(),
        ]),
      )
      .min(1)
      .max(4),
  })
  .strict();
const inspection = z.object({
  inspected: z.literal(true),
  source: z.object({
    assetId: z.uuid(),
    sha256: sha,
    bytes: z.number().int().positive(),
    mime: z.literal('image/png'),
    byteVerification: z.literal('sha256-and-size'),
    binding: z.object({
      kind: z.literal('completed-session-generation'),
      jobId: z.uuid(),
      layerZIndex: z.number().int().min(0).max(16).optional(),
    }),
  }),
  qa: z.object({
    version: z.literal('per-tile-alpha-qa-v1'),
    scope: z.literal('raw-png-alpha-visibility-only'),
    usage: z.enum(['tiles', 'animation']),
    visibilityPassed: z.literal(true),
    layout: gameAssetHandoffGrid,
    tiles: z
      .array(z.object({ name: z.string().min(1).max(60) }))
      .min(1)
      .max(128),
  }),
});
type Inspection = ReturnType<ToolContextArchive['assetTileInspection']>;
type Review = Awaited<ReturnType<ConversationAttachmentService['readPairedImageReview']>>;

export function createGameAssetHandoffTool(options: {
  root: string;
  packRoot?: string;
  projectId: string;
  executor: Pick<IsolatedExecutor, 'file'>;
  readInspection: (ref: string) => Inspection;
  findInspection?: (source: { jobId?: string; assetId: string; sha256: string }) =>
    { inspectionRef: string; record: Inspection } | undefined;
  readReview: (jobId: string, signal?: AbortSignal) => Promise<Review>;
  readGeneration: (jobId: string, signal?: AbortSignal) => Promise<GenerationJob>;
  readReference: (assetId: string) => ReturnType<typeof readNativeReferenceCrop>;
  imageEnabled?: boolean;
  videoScope?: { sessionId: string; runs: ReadonlySet<string> };
  requiresVideoDelivery?: boolean;
  requiresMotionDelivery?: boolean;
  incrementalProduction?: boolean;
  beforeCommit: (path: string, kinds: ReadonlySet<'image' | 'video'>) => Promise<void>;
}): AgentTool {
  const packRoot = options.packRoot ?? 'handoffs/assets/';
  if (!packRootPattern.test(packRoot)) throw Error('素材交接目录不在宿主分配的范围内');
  const imageEntry = Type.Object(
    {
      inspectionRef: Type.String({ pattern: '^[a-f0-9]{64}$' }),
      reviewJobId: Type.String({ format: 'uuid' }),
    },
    { additionalProperties: false },
  );
  const videoEntry = Type.Object(
    { videoJobId: Type.String({ format: 'uuid' }) },
    { additionalProperties: false },
  );
  const imageByReview = Type.Object(
    {
      imageJobId: Type.String({ format: 'uuid' }),
      reviewJobId: Type.String({ format: 'uuid' }),
    },
    { additionalProperties: false },
  );
  const reviewOnly = Type.Object(
    { reviewJobId: Type.String({ format: 'uuid' }) },
    { additionalProperties: false },
  );
  const entryTypes = [
    ...(options.imageEnabled === false ? [] : options.findInspection ? [reviewOnly, imageByReview, imageEntry] : [imageEntry]),
    ...(options.videoScope ? [videoEntry] : []),
  ];
  return {
    name: gameAssetHandoffToolName,
    label: '交接有原始回执的素材',
    executionMode: 'sequential',
    description:
      `将候选写入新的${packRoot}<pack>/manifest.json，每批最多4项，保留旧清单。` +
      (options.packRoot ? '锚图和完成的动作可使用不同的pack值，均保存在当前分配的目录内。' : '') +
      (options.imageEnabled !== false
        ? options.findInspection
          ? 'PNG首批先交付一项，传已完成的配对视觉检查{reviewJobId}。宿主按真实素材ID和SHA在本子任务回读匹配的像素检查及生成任务，并核对原片。也可传{imageJobId,reviewJobId}或指定旧检查{inspectionRef,reviewJobId}。'
          : 'PNG传inspect_game_asset_pixels的inspectionRef及配对analyze_attachment的已完成reviewJobId，宿主核对原片、实际像素及视觉回执。'
        : '') +
      (options.videoScope
        ? '动画视频传本子任务已完成的videoJobId，宿主绑定原生成产物及参考首尾帧，交给主Agent导入和透明抽帧，动作与Alpha仍待验收。'
        : '') +
      (options.requiresMotionDelivery
        ? '当前批次目标是动作。静图可以先交接当锚图，交接至少两格有序动画帧或已完成的动作视频后才结束本次交接。'
        : '') +
      (options.incrementalProduction
        ? '当前是完整初始素材职责。一批候选不结束本任务；继续授权范围内的其他增量，或用submit_game_asset_production逐项交接槽位方法和未完成职责。'
        : '完成素材交接后可交回当前子任务，前置锚图交接后继续制作依赖它的视频。') +
      '游戏内显示单独核验。',
    parameters: Type.Object(
      {
        pack: Type.String({ pattern: packPattern }),
        entries: Type.Array(
          entryTypes.length > 1 ? Type.Union(entryTypes) : entryTypes[0] ?? imageEntry,
          { minItems: 1, maxItems: 4 },
        ),
      },
      { additionalProperties: false },
    ),
    execute: async (_id, raw, signal) => {
      try {
        const { pack, entries } = input.parse(raw);
        const path = `${packRoot}${pack}/manifest.json`;
        const kinds = new Set(entries.map((entry) => ('videoJobId' in entry ? 'video' : 'image')));
        if (
          (kinds.has('video') && !options.videoScope) ||
          (kinds.has('image') && options.imageEnabled === false)
        )
          throw Error('当前角色未获该种素材交接能力');
        const generations = new Map<string, Promise<GenerationJob>>();
        const readJob = (jobId: string) => {
          let generation = generations.get(jobId);
          if (!generation) {
            generation = options.readGeneration(jobId, signal);
            generations.set(jobId, generation);
          }
          return generation;
        };
        const assets = await Promise.all(
          entries.map(async (entry) => {
            signal?.throwIfAborted();
            if ('videoJobId' in entry) {
              const job = await readJob(entry.videoJobId);
              const scope = options.videoScope!;
              const {
                asset,
                sourceReferenceAssetId,
                sourceReferenceSha256,
                lastFrameAssetId,
                lastFrameSha256,
              } = job;
              if (
                job.id !== entry.videoJobId ||
                job.projectId !== options.projectId ||
                job.sessionId !== scope.sessionId ||
                !scope.runs.has(job.requestId.split(':')[0]) ||
                job.kind !== 'video' ||
                job.status !== 'completed' ||
                asset?.mime !== 'video/mp4' ||
                asset.deletedAt ||
                !Number.isSafeInteger(asset.size) ||
                asset.size < 1 ||
                !sourceReferenceAssetId ||
                !sourceReferenceSha256 ||
                !!lastFrameAssetId !== !!lastFrameSha256
              )
                throw Error('需要本子任务带真实参考且已完成的视频回执，未写入交接清单');
              if (asset.size > projectAssetImportMaxBytes)
                throw Error('视频候选超过项目素材20MB导入上限，原视频任务仍保留');
              const native = options.readReference(sourceReferenceAssetId);
              if (
                native &&
                (native.assetId !== sourceReferenceAssetId ||
                  native.sha256 !== sourceReferenceSha256)
              )
                throw Error('视频引用的原片首帧已变化，未写入交接清单');
              return {
                name: (asset.name?.trim() || job.name?.trim() || '动画视频').slice(0, 180),
                mediaKind: 'video',
                backend: { jobId: job.id, assetId: asset.id, sha256: asset.sha256 },
                source: {
                  referenceAssetId: sourceReferenceAssetId,
                  referenceSha256: sourceReferenceSha256,
                  ...(native ? { frameId: native.frameId, seconds: native.seconds } : {}),
                  ...(lastFrameAssetId
                    ? { lastFrame: { assetId: lastFrameAssetId, sha256: lastFrameSha256 } }
                    : {}),
                },
                layout: { animation: true },
                qa: { motion: 'pending', alpha: 'pending' },
              };
            }
            const { reviewJobId } = entry;
            const review = await options.readReview(reviewJobId, signal);
            if (review?.jobId !== reviewJobId || !review.assetId || !review.sourceSha256)
              throw Error('找不到本子任务已完成的PNG配对视觉回执，请核对原reviewJobId');
            const selected = 'inspectionRef' in entry
              ? { inspectionRef: entry.inspectionRef, record: options.readInspection(entry.inspectionRef) }
              : options.findInspection?.({
                  ...('imageJobId' in entry ? { jobId: entry.imageJobId } : {}),
                  assetId: review.assetId,
                  sha256: review.sourceSha256,
                });
            if (!selected)
              throw Error('配对视觉回执所检查的素材缺少同源像素检查。请按实际生成jobId和该素材的图层执行inspect_game_asset_pixels');
            const { inspectionRef, record } = selected;
            const checked = inspection.safeParse(record.value);
            if (!checked.success)
              throw Error('该PNG的像素检查未通过或记录不完整。请核对实际格位、用途与Alpha，再选择可交接候选');
            const { source, qa } = checked.data;
            if (review.assetId !== source.assetId || review.sourceSha256 !== source.sha256)
              throw Error('像素检查与配对视觉检查使用了不同素材。请为同一图层配对，或传{reviewJobId}由宿主定位');
            const { jobId, layerZIndex } = source.binding;
            if ('imageJobId' in entry && entry.imageJobId !== jobId)
              throw Error('像素检查回执与指定的图片生成任务不一致');
            const job = await readJob(jobId);
            const layers = job.layers?.filter((layer) => layer.zIndex === layerZIndex) ?? [];
            const layer = layers.length === 1 ? layers[0] : undefined;
            const asset = layerZIndex === undefined ? job.asset : layer?.asset;
            const native =
              job.sourceReferenceAssetId && options.readReference(job.sourceReferenceAssetId);
            if (
              job.id !== jobId ||
              job.projectId !== options.projectId ||
              job.kind !== 'image' ||
              job.status !== 'completed' ||
              asset?.id !== source.assetId ||
              !!asset.deletedAt ||
              asset.sha256 !== source.sha256 ||
              asset.size !== source.bytes ||
              asset.mime !== source.mime ||
              !native ||
              native.assetId !== job.sourceReferenceAssetId ||
              native.sha256 !== job.sourceReferenceSha256 ||
              qa.tiles.length !== qa.layout.count
            )
              throw Error('像素检查、生成产物或生成时的原片回执不一致，未写入交接清单');
            if (review.referenceAssetId !== native.assetId || review.referenceSha256 !== native.sha256)
              throw Error('配对视觉检查没有使用生成时的原片版本。请用原素材和生成回执的sourceReferenceAssetId配对');
            const placement = nativeLayerPlacement(job, layerZIndex, native);
            return {
              name: (layer?.name?.trim() || asset.name?.trim() || qa.tiles[0].name).slice(0, 180),
              backend: { jobId, layerZIndex, assetId: asset.id, sha256: asset.sha256 },
              source: {
                frameId: native.frameId,
                referenceAssetId: native.assetId,
                referenceSha256: native.sha256,
                seconds: native.seconds,
              },
              layout: {
                ...qa.layout,
                animation: qa.usage === 'animation',
                names: qa.tiles.map((tile) => tile.name),
              },
              ...(placement ? { placement } : {}),
              qa: {
                pixelVisibility: {
                  technicalPassed: true,
                  scope: qa.scope,
                  inspectionRef,
                  archiveSha256: sha.parse(record.archiveSha256),
                },
                referenceComparison: {
                  status: 'completed',
                  jobId: reviewJobId,
                  outputSha256: sha.parse(review.outputSha256),
                },
              },
            };
          }),
        );
        if (new Set(assets.map((entry) => entry.backend.assetId)).size !== assets.length)
          throw Error('同一素材只能交接一次');
        const content =
          JSON.stringify(
            {
              version: kinds.has('video') ? gameMediaHandoffVersion : 'verified-image-handoff-v1',
              assets,
              grantsAcceptance: false,
            },
            null,
            2,
          ) + '\n';
        if (gameAssetHandoffCandidates(content).length !== assets.length)
          throw Error('交接字段无法被主Agent读取，未写入清单');
        await options.beforeCommit(path, kinds);
        signal?.throwIfAborted();
        try {
          await options.executor.file(
            options.root,
            true,
            'write_file',
            { path, content, createOnly: true },
            signal,
          );
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
          const existing = await options.executor.file<string>(
            options.root,
            false,
            'read_file',
            { path },
            signal,
          );
          if (existing !== content) throw Error('该批次清单已存在且内容不同，请使用新的pack名称');
        }
        const sha256 = createHash('sha256').update(content).digest('hex');
        const hasVideo = kinds.has('video');
        const readyToYield = options.incrementalProduction ? false : options.requiresVideoDelivery
          ? hasVideo
          : !options.requiresMotionDelivery || hasVideo ||
            assets.some((asset) => asset.layout.animation && 'count' in asset.layout && asset.layout.count >= 2);
        const videoAnchors = !readyToYield ? assets.flatMap(({ name, backend }) =>
          'layerZIndex' in backend && backend.layerZIndex !== undefined
            ? [{ name, referenceLayer: backend }]
            : [],
        ) : [];
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                path,
                sha256,
                assets: assets.length,
                readyToYield,
                ...(videoAnchors.length ? { videoAnchors } : {}),
                ...(!readyToYield
                  ? {
                      next: options.incrementalProduction
                        ? '本批候选已保存，完整初始素材职责仍在进行。继续其他增量；需交回Main时用submit_game_asset_production保留槽位、已有回执和未完成事项。'
                        : options.requiresVideoDelivery
                        ? '锚图已保存。当前交付还需要视频，继续使用该锚图生成、等待同一视频任务并交接。'
                        : '锚图已保存。沿用锚图和原片连续相位，交接经检查的多帧动作图集或已完成的动作视频。',
                    }
                  : {}),
                grantsAcceptance: false,
              }),
            },
          ],
          details: { path, sha256, readyToYield },
        };
      } catch (error) {
        signal?.throwIfAborted();
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                error: error instanceof Error ? error.message : '素材交接失败',
              }),
            },
          ],
          details: { failed: true },
        };
      }
    },
  };
}
